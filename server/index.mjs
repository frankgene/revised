import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskLevel } from '../src/commentLevels.js';
import { planReviewImport, ReviewImportError } from './importTasks.mjs';
import { AiReviewError, parseReviewEmail } from './reviewAI.mjs';
import { createAiSettingsStore } from './aiSettings.mjs';
import { replyMaterials, writeReviewReply } from './reviewReply.mjs';
import { demoFiles, demoPeople, newProject, seedWorkspace } from './seed.mjs';
import { isStaticSvg } from './svgImage.mjs';

const projectDirectory = fileURLToPath(new URL('../', import.meta.url));
const sessionDurationDays = 7;
const sessionDurationSeconds = sessionDurationDays * 24 * 60 * 60;
const cookieName = 'revision_session';
const minimumPasswordLength = 6;
const sharedFileLimitMb = 300;
const sharedFileMaxBytes = sharedFileLimitMb * 1024 * 1024;
const uploadDrainLimit = 8 * 1024 * 1024;
const jsonLimit = 12 * 1024 * 1024;
const amendmentGroupLimit = 100;
const amendmentTotalLimit = 12_000_000;
const documentMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const memberColors = ['#336b5a', '#6575a0', '#9b745b', '#9379a5', '#946552', '#567f84'];
const taskStatuses = ['todo', 'in-progress', 'done'];
const taskCommentLevels = ['main', 'minor'];
const fileTypes = {
  '.docx': documentMime,
  '.doc': 'application/msword',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.csv': 'text/plain',
  '.tsv': 'text/plain',
  '.log': 'text/plain',
  '.bib': 'text/plain',
};
const imageTypes = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};
const inlineFileTypes = new Set(['application/pdf', 'text/plain', ...Object.values(imageTypes)]);
const assetTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

class HttpError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `请填写${label}（最多 ${max} 字符）。`);
  }
  return value.trim();
}

function optionalText(value, label, max) {
  if (typeof value !== 'string' || value.length > max) {
    throw new HttpError(400, `${label}格式错误或超过 ${max} 字符。`);
  }
  return value;
}

function normalizeName(value) {
  return typeof value === 'string' ? value.trim().normalize('NFKC').toLowerCase() : '';
}

function validPassword(password) {
  return typeof password === 'string' && password.length >= minimumPasswordLength && password.length <= 256 && Boolean(password.trim());
}

function configuredPublicOrigin(value) {
  if (!value?.trim()) return undefined;
  const origin = value.trim();
  if (/^https?:\/\/[^\s/?#@\\]+\/?$/iu.test(origin)) {
    try {
      return new URL(origin).origin;
    } catch {
      // Report an invalid configured value without exposing it.
    }
  }
  throw new Error('WORKSPACE_PUBLIC_ORIGIN must be an HTTP(S) origin without a path, query, or credentials.');
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
}

function checkPassword(record, password) {
  const [salt, expected] = record.split(':');
  return timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(expected, 'hex'));
}

function publicMember({ id, name, role, color }) {
  return { id, name, role, color };
}

function publicSession(user, expires) {
  return { user: publicMember(user), expiresAt: new Date(expires).toISOString() };
}

function sessionKey(request) {
  const match = request.headers.cookie?.match(/(?:^|;\s*)revision_session=([0-9a-f]{64})(?:;|$)/u);
  return match ? createHash('sha256').update(match[1]).digest('hex') : undefined;
}

async function readBody(request, limit) {
  if (Number(request.headers['content-length']) > limit) throw new HttpError(413, '提交内容超过大小限制。');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw new HttpError(413, '提交内容超过大小限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function uploadSizeError(label) {
  return new HttpError(413, `单个${label}最大为 ${sharedFileLimitMb} MB。`);
}

function rejectUploadSize(request, response, label) {
  response.setHeader('Connection', 'close');
  request.resume();
  return uploadSizeError(label);
}

async function streamUpload(request, response, target, label, hash) {
  const header = Buffer.alloc(1_024);
  let headerBytes = 0;
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > sharedFileMaxBytes) {
      // Finish ordinary chunked overages without writing them or resetting the connection.
      if (size - sharedFileMaxBytes > uploadDrainLimit) throw rejectUploadSize(request, response, label);
      continue;
    }
    if (headerBytes < header.length) headerBytes += chunk.copy(header, headerBytes, 0, header.length - headerBytes);
    hash?.update(chunk);
    await target.writeFile(chunk);
  }
  if (size > sharedFileMaxBytes) throw uploadSizeError(label);
  return { size, header: header.subarray(0, headerBytes) };
}

async function stageUpload(request, response, directory, { label, hash }, finishUpload) {
  if (Number(request.headers['content-length']) > sharedFileMaxBytes) throw rejectUploadSize(request, response, label);
  const staging = join(directory, `${randomUUID()}.upload`);
  let target;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    target = await open(staging, 'wx', 0o600);
    const { size, header } = await streamUpload(request, response, target, label, hash).finally(() => target.close());
    // SVG validation can still be reading the staged file at this point.
    return await finishUpload({ staging, size, header, digest: hash?.digest('hex') });
  } catch (error) {
    if (error.code === 'ENOSPC') {
      response.setHeader('Connection', 'close');
      request.resume();
      throw new HttpError(507, `服务器磁盘空间不足，无法保存此${label}。`);
    }
    throw error;
  } finally {
    if (target) rmSync(staging, { force: true });
  }
}

function imageExtension(header) {
  const signature = header.subarray(0, 12).toString('latin1');
  if (signature.startsWith('\x89PNG\r\n\x1a\n')) return '.png';
  if (signature.startsWith('\xff\xd8\xff')) return '.jpg';
  if (signature.startsWith('GIF87a') || signature.startsWith('GIF89a')) return '.gif';
  if (signature.startsWith('RIFF') && signature.slice(8) === 'WEBP') return '.webp';
  if (header.length >= 14 && signature.startsWith('BM')) return '.bmp';
  if (header.length >= 16 && signature.slice(4, 8) === 'ftyp') {
    const end = Math.min(header.length, header.readUInt32BE(0));
    for (let offset = 8; offset + 4 <= end; offset += 4) {
      if (offset === 12) continue;
      const brand = header.toString('latin1', offset, offset + 4);
      if (brand === 'avif' || brand === 'avis') return '.avif';
    }
  }
  return undefined;
}

async function readJson(request, limit = jsonLimit) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, '请以 JSON 格式提交数据。');
  }
  const body = await readBody(request, limit);
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
    return value;
  } catch {
    throw new HttpError(400, '请求内容无法解析。');
  }
}

function verifyOrigin(request) {
  const site = request.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, '请求来源无权访问项目。');
  if (!site && request.headers.origin) {
    try {
      if (new URL(request.headers.origin).host === request.headers.host) return;
    } catch {
      // Reject a malformed Origin the same way as any foreign origin.
    }
    throw new HttpError(403, '请求来源无权访问项目。');
  }
}

function fileDisposition(file, attachment) {
  const asciiName = file.name.replace(/[^\w. -]/gu, '_');
  const encodedName = encodeURIComponent(file.name).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16)}`);
  return `${attachment ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

function fileRange(value, size) {
  if (!value) return null;
  const match = value.match(/^bytes=(\d*)-(\d*)$/u);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start < size && start <= end ? { start, end } : false;
}

function serveAsset(request, response, url, staticDirectory) {
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(404, '页面不存在。');
  const pathname = decodeURIComponent(url.pathname);
  let asset = resolve(staticDirectory, `.${pathname}`);
  const assetRelative = relative(staticDirectory, asset);
  if (assetRelative.startsWith('..') || isAbsolute(assetRelative)) throw new HttpError(404, '页面不存在。');
  if (!statSync(asset, { throwIfNoEntry: false })?.isFile()) {
    if (extname(pathname)) throw new HttpError(404, '文件不存在。');
    asset = join(staticDirectory, 'index.html');
  }
  const info = statSync(asset, { throwIfNoEntry: false });
  if (!info?.isFile()) throw new HttpError(404, '前端尚未构建。请先运行 npm run build。');
  response.writeHead(200, {
    'Content-Type': assetTypes[extname(asset).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': assetRelative.split(/[\\/]/u)[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (request.method === 'HEAD') response.end();
  else createReadStream(asset).on('error', () => response.destroy()).pipe(response);
}

function readCitations(value) {
  if (!Array.isArray(value) || value.length > 300) throw new HttpError(400, '参考文献列表格式无效。');
  return value.map((citation) => {
    const id = requiredText(citation?.id, '引文编号', 128);
    const text = requiredText(citation?.text, '参考文献信息', 10_000);
    const url = optionalText(citation?.url ?? '', '参考文献链接', 2_000).trim();
    if (url) {
      try {
        if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Invalid URL protocol');
      } catch {
        throw new HttpError(400, '请提供有效的 HTTP 或 HTTPS 参考文献链接。');
      }
    }
    return { id, text, url };
  });
}

function taskConfig(project, members, value, allowUnassigned = false) {
  const { reviewerId, typeId, assigneeIds } = value;
  if (!project.reviewers.some((item) => item.id === reviewerId)) throw new HttpError(400, '请选择回复章节。');
  if (!project.types.some((item) => item.id === typeId)) throw new HttpError(400, '请选择任务类型。');
  if (!Array.isArray(assigneeIds) || (!allowUnassigned && !assigneeIds.length) || assigneeIds.length > members.length
    || assigneeIds.some((id) => !members.some((member) => member.id === id))) {
    throw new HttpError(400, '请至少选择一位任务完成人。');
  }
  const config = {
    reviewerId,
    typeId,
    assigneeIds: [...new Set(assigneeIds)],
    prompt: requiredText(value.prompt, '审稿意见或任务说明', 80_000),
  };
  if (Object.hasOwn(value, 'commentLevel')) {
    if (!taskCommentLevels.includes(value.commentLevel)) throw new HttpError(400, '审稿意见级别无效。');
    config.commentLevel = value.commentLevel;
  }
  return config;
}

function publicTask({ title, commentLevel, ...task }) {
  return { ...task, commentLevel: taskCommentLevels.includes(commentLevel) ? commentLevel : 'main' };
}

function amendmentGroup(location, amendment) {
  return {
    location: optionalText(location, '修改位置', 4_000),
    amendment: optionalText(amendment, '修改原文', 8_000_000),
  };
}

function setAmendmentGroups(task, groups) {
  const length = groups.reduce((total, group) => total + group.location.length + group.amendment.length, 0);
  if (length > amendmentTotalLimit) throw new HttpError(400, `修改位置和原文合计不得超过 ${amendmentTotalLimit} 字符。`);
  task.amendments = groups;
  task.location = groups[0]?.location ?? '';
  task.amendment = groups[0]?.amendment ?? '';
}

function updateTaskAmendments(task, body) {
  if (Object.hasOwn(body, 'amendments')) {
    if (!Array.isArray(body.amendments)) throw new HttpError(400, '修改位置和原文格式无效。');
    if (body.amendments.length > amendmentGroupLimit) throw new HttpError(400, `修改位置和原文最多可保存 ${amendmentGroupLimit} 组。`);
    const groups = body.amendments.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new HttpError(400, '修改位置和原文格式无效。');
      return amendmentGroup(entry.location, entry.amendment);
    });
    setAmendmentGroups(task, groups);
    return;
  }

  const changesLocation = Object.hasOwn(body, 'location');
  const changesAmendment = Object.hasOwn(body, 'amendment');
  if (!changesLocation && !changesAmendment) return;
  const groups = Array.isArray(task.amendments) ? task.amendments : null;
  const previous = groups ? groups[0] : task;
  const updated = amendmentGroup(
    changesLocation ? body.location : (previous?.location ?? ''),
    changesAmendment ? body.amendment : (previous?.amendment ?? ''),
  );
  if (!groups) {
    Object.assign(task, updated);
    return;
  }
  const hasFirstGroup = groups.length > 0 || updated.location !== '' || updated.amendment !== '';
  setAmendmentGroups(task, hasFirstGroup ? [updated, ...groups.slice(1)] : []);
}

function taskRecord(config, previous) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(), answer: '', suggestion: '', amendment: '', location: '', citations: [], status: 'todo',
    ...(!previous && { createdAt: now }),
    ...previous,
    ...config,
    revision: (previous?.revision ?? 0) + 1,
    updatedAt: now,
  };
}

function splitTaskPrompt(prompt, splitAt) {
  const source = prompt.replace(/\r\n?/gu, '\n');
  if (splitAt <= 0 || splitAt >= source.length) throw new HttpError(400, '请选择题目原文中的有效拆分位置。');
  const preceding = source.charCodeAt(splitAt - 1);
  const following = source.charCodeAt(splitAt);
  if (preceding >= 0xd800 && preceding <= 0xdbff && following >= 0xdc00 && following <= 0xdfff) {
    throw new HttpError(400, '拆分位置不能截断一个字符。');
  }
  const before = source.slice(0, splitAt).trim();
  const after = source.slice(splitAt).trim();
  if (!before || !after) throw new HttpError(400, '拆分前后都需要有题目原文。');
  return { before, after };
}

function migrateWorkspace(previous) {
  const { demo, version, project, reviewers, types, tasks, comments, files } = previous;
  const usedNames = new Set();
  const members = previous.members.map(({ username, ...member }) => {
    const original = (member.name?.trim() || username || '成员').slice(0, 80);
    let name = original;
    for (let number = 2; usedNames.has(normalizeName(name)); number++) {
      const suffix = ` (${number})`;
      name = original.slice(0, 80 - suffix.length) + suffix;
    }
    usedNames.add(normalizeName(name));
    return { ...member, name };
  });
  const migrated = {
    ...newProject({ id: demo ? 'demo-project' : undefined, ...project }),
    version, reviewers, types, tasks, comments, files,
    joinedMemberIds: members.filter((member) => member.role !== 'admin').map((member) => member.id),
  };
  return { demo: demo === true, version, members, projects: [migrated] };
}

function isAssigned(project, memberId) {
  return project.tasks.some((task) => task.assigneeIds.includes(memberId));
}

function canAccessProject(project, user) {
  return user.role === 'admin' || project.joinedMemberIds.includes(user.id) || isAssigned(project, user.id);
}

function publicProject(project, user) {
  const { id, title, round, version, tasks, files, comments, shareToken } = project;
  return {
    id, title, round, version, taskCount: tasks.length, fileCount: files.length, commentCount: comments.length,
    completedCount: tasks.filter((task) => task.status === 'done').length,
    ...(user.role === 'admin' ? { shareToken } : {}),
  };
}

function checkedStorageDirectory(path, parent) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid project asset directory');
  const actual = realpathSync(path);
  if (relative(parent, dirname(actual))) throw new Error('Project asset directory is outside its storage parent');
  return actual;
}

function removeCheckedAsset(directory, name) {
  const path = join(directory, name);
  if (relative(directory, dirname(path))) throw new Error('Invalid project asset name');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || relative(directory, dirname(realpathSync(path)))) {
    throw new Error('Invalid project asset path');
  }
  unlinkSync(path);
}

const storageIdPattern = /^[a-zA-Z0-9_-]{1,128}$/u;
const storedImageIdPattern = /^[0-9a-f]{64}$/u;
const stagingNamePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.upload$/u;

function projectAssetReferences(projectId, projects) {
  const sharedFiles = new Set();
  const linkedFiles = new Set();
  const linkedImages = new Set();
  const assetLink = /\/api\/projects\/([a-z0-9_-]+)\/(files|images)\/([a-z0-9_-]+)/giu;
  function addLinks(value) {
    if (typeof value !== 'string' || !value.includes('/api/projects/')) return;
    for (const [, project, kind, id] of value.matchAll(assetLink)) {
      if (project.toLowerCase() !== projectId.toLowerCase()) continue;
      (kind.toLowerCase() === 'files' ? linkedFiles : linkedImages).add(id.toLowerCase());
    }
  }
  for (const project of projects) {
    for (const file of project.files) if (typeof file.id === 'string') sharedFiles.add(file.id.toLowerCase());
    for (const comment of project.comments) addLinks(comment.text);
    for (const task of project.tasks) {
      for (const text of [task.answer, task.amendment, task.location, task.suggestion, task.prompt]) addLinks(text);
      for (const { url } of task.citations ?? []) addLinks(url);
      for (const { location, amendment } of task.amendments ?? []) {
        addLinks(location);
        addLinks(amendment);
      }
    }
  }
  return { sharedFiles, linkedFiles, linkedImages };
}

export function createWorkspaceServer({
  dataDirectory = process.env.WORKSPACE_DATA_DIR || join(projectDirectory, 'data'),
  staticDirectory = join(projectDirectory, 'dist'),
  demo = process.env.WORKSPACE_DEMO !== '0',
  secureCookie = process.env.SECURE_COOKIE === '1',
  publicOrigin = process.env.WORKSPACE_PUBLIC_ORIGIN,
} = {}) {
  const advertisedOrigin = configuredPublicOrigin(publicOrigin);
  const filesDirectory = join(dataDirectory, 'files');
  const imagesDirectory = join(dataDirectory, 'images');
  const statePath = join(dataDirectory, 'workspace.json');
  mkdirSync(filesDirectory, { recursive: true, mode: 0o700 });

  function saveState(next) {
    const temporary = `${statePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, statePath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  if (!existsSync(statePath)) {
    const adminName = (process.env.WORKSPACE_ADMIN_NAME || demoPeople[0].name).trim();
    const adminPassword = process.env.WORKSPACE_ADMIN_PASSWORD || (demo ? 'demo1234' : '');
    if (!validPassword(adminPassword)) {
      throw new Error(`Set WORKSPACE_ADMIN_PASSWORD to a password between ${minimumPasswordLength} and 256 characters.`);
    }
    if (!adminName || adminName.length > 80 || (demo && demoPeople.slice(1).some((person) => normalizeName(person.name) === normalizeName(adminName)))) {
      throw new Error('WORKSPACE_ADMIN_NAME must be nonempty, at most 80 characters, and distinct from the sample member names.');
    }
    if (demo) {
      for (const file of demoFiles) writeFileSync(join(filesDirectory, file.id), file.body, { mode: 0o600 });
    }
    saveState(seedWorkspace({ demo, adminName, adminPassword, hashPassword }));
  }

  let state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (!demo && state.demo === true) {
    throw new Error('Set WORKSPACE_DATA_DIR to a separate directory for a non-demo workspace.');
  }
  if (!Array.isArray(state.projects)) {
    state = migrateWorkspace(state);
    saveState(state);
  }
  function canOfferDemo() {
    return demo && state.demo === true && state.members.some((member) => normalizeName(member.name) === normalizeName(demoPeople[0].name)
      && member.role === 'admin' && checkPassword(member.password, 'demo1234'));
  }

  let offerDemo = canOfferDemo();
  const dummyPassword = hashPassword(randomUUID());
  const sessions = new Map();
  const attempts = new Map();
  const aiSettings = createAiSettingsStore(dataDirectory);

  function commit(changes) {
    const next = { ...state, ...changes, version: state.version + 1 };
    saveState(next);
    state = next;
    return next.version;
  }

  function commitProject(project, changes) {
    if (!state.projects.some((item) => item.id === project.id)) {
      throw new HttpError(404, '项目不存在。', { code: 'PROJECT_NOT_FOUND' });
    }
    const updated = { ...project, ...changes, version: project.version + 1 };
    commit({ projects: state.projects.map((item) => item.id === project.id ? updated : item) });
    return updated.version;
  }

  function requireProject(id, user) {
    const project = state.projects.find((item) => item.id === id);
    if (!project) throw new HttpError(404, '项目不存在。', { code: 'PROJECT_NOT_FOUND' });
    if (!canAccessProject(project, user)) throw new HttpError(403, '你还没有此项目的访问权限。');
    return project;
  }

  function currentProject(request, projectId) {
    const { user } = requireSession(request);
    return { user, project: requireProject(projectId, user) };
  }

  async function updateDictionary(request, response, projectId) {
    const body = await readJson(request, 1024);
    // Recheck access and read the latest list after the asynchronous body read.
    const { project } = currentProject(request, projectId);
    const word = requiredText(body.word, '单词', 64).replaceAll('’', "'");
    if (Object.keys(body).length !== 1 || !/[a-z]/iu.test(word) || !/^[a-z0-9]+(?:['-][a-z0-9]+)*$/iu.test(word)) {
      throw new HttpError(400, '请输入一个英文单词，可包含数字、撇号或连字符。');
    }
    const words = project.dictionary ?? [];
    const index = words.findIndex(entry => entry.toLowerCase() === word.toLowerCase());
    const adding = request.method === 'POST';
    if (adding === (index >= 0)) return sendJson(response, 200, { words });
    if (adding && words.length >= 10000) throw new HttpError(400, '项目词典已满，请先移除不再使用的单词。');
    const dictionary = adding ? [...words, word] : words.filter((_, i) => i !== index);
    // Dictionary changes do not invalidate other collaborators' task snapshots.
    commit({ projects: state.projects.map(item => item.id === projectId ? { ...item, dictionary } : item) });
    sendJson(response, 200, { words: dictionary });
  }

  async function createProject(request, response) {
    const { title, round } = await readJson(request);
    const { user } = requireSession(request);
    requireAdmin(user);
    const project = newProject({
      title: requiredText(title, '项目标题', 200),
      round: requiredText(round ?? '第一轮返修', '返修轮次', 80),
    });
    project.aiOwnerId = user.id;
    commit({ projects: [...state.projects, project] });
    sendJson(response, 201, { project: publicProject(project, user) });
  }

  function cleanupDeletedProjectAssets(project, remaining) {
    let cleanupPending = false;
    function report(error) {
      cleanupPending = true;
      console.warn('Project asset cleanup incomplete', project.id, error.code ?? error.message);
    }
    let root;
    let references;
    try {
      root = realpathSync(dataDirectory);
      references = projectAssetReferences(project.id, remaining);
    } catch (error) {
      report(error);
      return cleanupPending;
    }
    try {
      const sharedDirectory = checkedStorageDirectory(filesDirectory, root);
      if (sharedDirectory) {
        for (const { id } of project.files) {
          try {
            if (typeof id !== 'string' || !storageIdPattern.test(id)) throw new Error('Invalid shared file identifier');
            const key = id.toLowerCase();
            if (references.sharedFiles.has(key)) continue;
            if (references.linkedFiles.has(key)) throw new Error('Shared file is linked from another project');
            removeCheckedAsset(sharedDirectory, id);
          } catch (error) {
            report(error);
          }
        }
      }
    } catch (error) {
      report(error);
    }

    try {
      const assetDirectory = checkedStorageDirectory(imagesDirectory, root);
      if (!assetDirectory) return cleanupPending;
      if (!storageIdPattern.test(project.id) || remaining.some((item) => item.id.toLowerCase() === project.id.toLowerCase())) {
        throw new Error('Unsafe project image identifier');
      }
      const directory = checkedStorageDirectory(join(assetDirectory, project.id), assetDirectory);
      if (!directory) return cleanupPending;
      for (const name of readdirSync(directory)) {
        const extension = extname(name);
        const digest = name.slice(0, -extension.length);
        const isImage = Object.hasOwn(imageTypes, extension) && storedImageIdPattern.test(digest);
        if ((!isImage && !stagingNamePattern.test(name)) || references.linkedImages.has(digest)) continue;
        try {
          removeCheckedAsset(directory, name);
        } catch (error) {
          report(error);
        }
      }
      rmdirSync(directory);
    } catch (error) {
      report(error);
    }
    return cleanupPending;
  }

  async function manageProject(request, response, id) {
    const body = await readJson(request);
    const { user, project } = currentProject(request, id);
    requireAdmin(user);
    if (!Number.isSafeInteger(body.version) || body.version < 1) throw new HttpError(400, '项目版本无效。');
    if (project.version !== body.version) {
      throw new HttpError(409, '项目已有更新，请查看最新版本。', { project: publicProject(project, user) });
    }
    if (request.method === 'PATCH') {
      const title = requiredText(body.title, '项目标题', 200);
      const version = title === project.title ? project.version : commitProject(project, { title });
      return sendJson(response, 200, { project: publicProject({ ...project, title, version }, user) });
    }

    if (body.confirmTitle !== project.title) throw new HttpError(400, '请输入与当前项目标题完全一致的名称。');
    const remaining = state.projects.filter((item) => item.id !== id);
    commit({ projects: remaining });
    const cleanupPending = cleanupDeletedProjectAssets(project, remaining);
    sendJson(response, 200, { removedId: id, ...(cleanupPending && { cleanupPending: true }) });
  }

  async function joinProject(request, response) {
    const { token } = await readJson(request);
    const { user } = requireSession(request);
    const code = requiredText(token, '项目分享码', 128);
    const project = state.projects.find((item) => item.shareToken === code);
    if (!project) throw new HttpError(404, '分享链接无效，请向管理员索取有效链接。');
    let version = project.version;
    if (user.role !== 'admin' && !project.joinedMemberIds.includes(user.id)) {
      version = commitProject(project, { joinedMemberIds: [...project.joinedMemberIds, user.id] });
    }
    sendJson(response, 200, { project: publicProject({ ...project, version }, user) });
  }

  function projectWorkspace(project, user) {
    const { version, reviewers, types, tasks, comments, files } = project;
    const participants = new Set([
      ...project.joinedMemberIds,
      ...tasks.flatMap((task) => task.assigneeIds),
      ...comments.map((comment) => comment.authorId),
    ]);
    const members = user.role === 'admin' ? state.members : state.members.filter((member) => participants.has(member.id));
    return {
      version, project: publicProject(project, user), members: members.map(publicMember),
      reviewers, types, tasks: tasks.map(publicTask), comments, files,
    };
  }

  function setSessionCookie(request, response, token, maxAge) {
    const secure = secureCookie || request.socket.encrypted;
    response.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  }

  async function login(request, response) {
    const { name, password } = await readJson(request);
    const normalized = normalizeName(name);
    const remote = request.socket.remoteAddress;
    const now = Date.now();
    const attempt = attempts.get(remote);
    if (attempt?.expires > now && attempt.count >= 25) throw new HttpError(429, '登录尝试过于频繁，请稍后重试。');
    const member = state.members.find((person) => normalizeName(person.name) === normalized);
    const passwordMatches = typeof password === 'string' && password.length <= 256
      && checkPassword(member?.password ?? dummyPassword, password);
    if (!member || !passwordMatches) {
      attempts.set(remote, { count: attempt?.expires > now ? attempt.count + 1 : 1, expires: now + 60_000 });
      throw new HttpError(401, '姓名或密码不正确。');
    }

    attempts.delete(remote);
    for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
    const oldKey = sessionKey(request);
    if (oldKey) sessions.delete(oldKey);
    const token = randomBytes(32).toString('hex');
    const expires = Date.now() + sessionDurationSeconds * 1_000;
    sessions.set(createHash('sha256').update(token).digest('hex'), { userId: member.id, expires });
    setSessionCookie(request, response, token, sessionDurationSeconds);
    sendJson(response, 200, publicSession(member, expires));
  }

  function requireSession(request) {
    const key = sessionKey(request);
    const current = sessions.get(key);
    const member = current && current.expires > Date.now() && state.members.find((item) => item.id === current.userId);
    if (!member) {
      if (key) sessions.delete(key);
      throw new HttpError(401, '请登录后继续。');
    }
    return { user: member, expires: current.expires };
  }

  function requireAdmin(user) {
    if (user.role !== 'admin') throw new HttpError(403, '此操作需要管理员权限。');
  }

  function revokeUserSessions(userId, keepKey) {
    for (const [key, session] of sessions) {
      if (session.userId === userId && key !== keepKey) sessions.delete(key);
    }
  }

  function findTask(project, id) {
    const task = project.tasks.find((item) => item.id === id);
    if (!task) throw new HttpError(404, '任务不存在或已被移除。');
    return task;
  }

  function saveTask(response, project, task, previous) {
    const saved = publicTask(task);
    const tasks = previous ? project.tasks.map((item) => item.id === saved.id ? saved : item) : [...project.tasks, saved];
    sendJson(response, previous ? 200 : 201, { task: saved, version: commitProject(project, { tasks }) });
  }

  function taskPlacement(project, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !['anchorId', 'position', 'revision', 'splitAt'].includes(key))) {
      throw new HttpError(400, '任务插入位置无效。');
    }
    const { anchorId, position, revision, splitAt } = value;
    if (typeof anchorId !== 'string' || !anchorId || !['before', 'after'].includes(position) ||
      !Number.isSafeInteger(revision) || revision < 1) throw new HttpError(400, '任务插入位置或参照题版本无效。');
    if (Object.hasOwn(value, 'splitAt') && (position !== 'after' || !Number.isSafeInteger(splitAt))) {
      throw new HttpError(400, '拆分任务必须插入原题下方，并提供有效的拆分位置。');
    }
    const index = project.tasks.findIndex((task) => task.id === anchorId);
    if (index < 0) throw new HttpError(404, '参照任务不存在或已被移除。');
    const anchor = project.tasks[index];
    if (anchor.revision !== revision) {
      throw new HttpError(409, '参照任务已有较新的版本，请先查看更新。', { task: publicTask(anchor), version: project.version });
    }
    return { anchor, index, position, splitAt };
  }

  function savePlacedTask(response, project, task, placement, anchorTask) {
    const { index, position } = placement;
    const saved = publicTask(task);
    const tasks = [...project.tasks];
    if (anchorTask) tasks[index] = anchorTask;
    tasks.splice(index + (position === 'after' ? 1 : 0), 0, saved);
    const version = commitProject(project, { tasks });
    sendJson(response, 201, { task: saved, version, ...(anchorTask && { anchorTask }) });
  }

  async function configureTask(request, response, projectId, id) {
    const body = await readJson(request);
    const { project, user } = currentProject(request, projectId);
    requireAdmin(user);
    if (id && Object.hasOwn(body, 'placement')) throw new HttpError(400, '只能在新建任务时指定插入位置。');
    const previous = id && findTask(project, id);
    if (previous && Object.hasOwn(body, 'revision')) {
      if (!Number.isSafeInteger(body.revision) || body.revision < 1) throw new HttpError(400, '任务版本无效。');
      if (body.revision !== previous.revision) {
        throw new HttpError(409, '该任务已有较新的版本，请先查看更新。', { task: publicTask(previous), version: project.version });
      }
    }
    const placement = Object.hasOwn(body, 'placement') ? taskPlacement(project, body.placement) : null;
    const config = taskConfig(project, state.members, body, placement?.anchor.assigneeIds.length === 0);
    let anchorTask;
    if (placement) {
      const { anchor, splitAt } = placement;
      const reviewer = project.reviewers.find((item) => item.id === anchor.reviewerId);
      const anchorType = project.types.find((item) => item.id === anchor.typeId);
      const newType = project.types.find((item) => item.id === config.typeId);
      if (config.reviewerId !== anchor.reviewerId || taskLevel(config, reviewer, newType) !== taskLevel(anchor, reviewer, anchorType)) {
        throw new HttpError(400, '新任务必须与参照任务属于同一章节和意见层级。');
      }
      if (splitAt !== undefined) {
        const { before, after } = splitTaskPrompt(anchor.prompt, splitAt);
        if (config.prompt.replace(/\r\n?/gu, '\n') !== after) {
          throw new HttpError(400, '新题原文必须与拆分位置后的原文一致。');
        }
        config.prompt = after;
        anchorTask = publicTask(taskRecord({ prompt: before }, anchor));
      }
    }
    const task = taskRecord(config, previous);
    if (Object.hasOwn(body, 'suggestion')) task.suggestion = optionalText(body.suggestion, '预填回复', 80_000);
    if (!anchorTask && Object.hasOwn(body, 'answer')) task.answer = optionalText(body.answer, '作者回复', 8_000_000);
    if (placement) return savePlacedTask(response, project, task, placement, anchorTask);
    saveTask(response, project, task, previous);
  }

  async function manageAiSettings(request, response, store) {
    const body = request.method === 'PUT' ? await readJson(request) : null;
    const { user } = requireSession(request);
    requireAdmin(user);
    if (request.method === 'GET') return sendJson(response, 200, await store.describe(user.id));
    if (request.method === 'PUT') return sendJson(response, 200, await store.save(user.id, body));
    if (request.method === 'DELETE') return sendJson(response, 200, await store.remove(user.id));
    throw new HttpError(405, '请求方法无效。');
  }

  async function parseReviewForProject(request, response, projectId) {
    const body = await readJson(request);
    const { project, user } = currentProject(request, projectId);
    requireAdmin(user);
    const { email } = body;
    // Old admin tabs may still supply a complete one-shot configuration.
    // Never mix a supplied destination with a saved secret.
    const settings = !aiSettings.describe(user.id).configured && body.url && body.model && body.apiKey
      ? { url: body.url, model: body.model, apiKey: body.apiKey, stream: body.stream === true }
      : aiSettings.credentials(user.id);
    return runAiRequest(request, response, {
      operation: 'import', stream: settings.stream, inputChars: typeof email === 'string' ? email.length : 0,
    }, async (signal, options) => ({ groups: await parseReviewEmail({ ...settings, email }, project, signal, options) }));
  }

  async function replyForTask(request, response, projectId, taskId) {
    const body = await readJson(request);
    const { project, user } = currentProject(request, projectId);
    const task = findTask(project, taskId);
    if (!task.assigneeIds.includes(user.id)) throw new HttpError(403, '只有本题完成人可以使用 AI 回复。');
    if (body.revision !== undefined && body.revision !== task.revision) {
      throw new HttpError(409, '这道题已更新，请先查看最新版本再生成回复。');
    }
    const input = replyMaterials(task, project, body);
    // Both settings belong to the project creator. Older workspaces had one
    // administrator and did not record the creator on each project.
    const owner = state.members.find(item => item.role === 'admin' && item.id === project.aiOwnerId)
      ?? state.members.find(item => item.role === 'admin');
    if (!owner || !aiSettings.describe(owner.id).configured) {
      throw new HttpError(409, user.role === 'admin' ? '请先在右上角账号菜单的「模型设置」中配置模型。' : '请联系管理员在「模型设置」中配置模型。');
    }
    const settings = aiSettings.credentials(owner.id);
    return runAiRequest(request, response, {
      operation: input.mode, stream: settings.stream, inputChars: JSON.stringify(input).length,
    }, async (signal, options) => {
      const result = await writeReviewReply(settings, input, signal, options, aiSettings.prompt.custom(owner.id));
      const current = currentProject(request, projectId);
      const latest = findTask(current.project, taskId);
      if (!latest.assigneeIds.includes(current.user.id) || task.revision !== latest.revision) {
        throw new HttpError(409, '生成期间任务或分工已更新，请查看最新版本。');
      }
      return result;
    });
  }

  async function runAiRequest(request, response, { operation, stream, inputChars }, run) {
    if (response.destroyed) return;
    const streamingClient = request.headers.accept?.includes('application/x-ndjson');
    const connection = new AbortController();
    const disconnect = () => connection.abort();
    response.once('close', disconnect);
    const start = Date.now();
    const requestId = randomUUID().slice(0, 12);
    let lastSent = 0;
    let lastPhase;
    let heartbeat;
    let stats = { phase: 'connecting', receivedBytes: 0, receivedChars: 0 };
    let connectedMs;
    let firstByteMs;
    const progress = (value) => {
      stats = value;
      const now = Date.now();
      if (value.phase === 'waiting') connectedMs ??= now - start;
      if (value.receivedBytes) firstByteMs ??= now - start;
      if (!streamingClient || response.destroyed || response.writableNeedDrain) return;
      if (lastPhase === value.phase && now - lastSent < 600) return;
      lastPhase = value.phase;
      lastSent = now;
      response.write(JSON.stringify({ requestId, phase: value.phase, elapsedMs: now - start, receivedChars: value.receivedChars }) + '\n');
    };
    if (streamingClient) {
      response.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      progress(stats);
      heartbeat = setInterval(() => progress(stats), 10_000);
    }
    const finish = (status, data) => {
      if (response.destroyed) return;
      if (streamingClient) response.end(JSON.stringify({ ...data, requestId, status }) + '\n');
      else sendJson(response, status, data);
    };
    try {
      const result = await run(connection.signal, { onProgress: progress });
      finish(200, result);
    } catch (error) {
      if (response.destroyed) return;
      const known = error instanceof AiReviewError || error instanceof HttpError;
      const status = known ? error.status : 502;
      const message = known ? error.message : 'AI 请求未完成，请检查模型配置后重试。';
      // Only bounded, allowlisted measurements. Never persist provider data,
      // connection details, secrets, account information or the review text.
      if (status >= 500 || status === 422) {
        recordAiFailure({
          requestId, time: new Date(start).toISOString(), status, phase: stats.phase,
          upstreamStatus: stats.upstreamStatus, operation, stream: stream === true, inputChars,
          connectedMs, firstByteMs, elapsedMs: Date.now() - start, receivedBytes: stats.receivedBytes,
        });
      }
      finish(status, { error: message, requestId });
    } finally {
      clearInterval(heartbeat);
      response.off('close', disconnect);
    }
  }

  function recordAiFailure(entry) {
    const path = join(dataDirectory, 'ai-diagnostics.jsonl');
    try {
      const previous = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').slice(-49) : [];
      writeFileSync(path, [...previous, JSON.stringify(entry)].join('\n') + '\n', { mode: 0o600 });
    } catch {
      console.warn('Could not write AI diagnostics for request', entry.requestId);
    }
  }

  async function importReviewForProject(request, response, projectId) {
    const body = await readJson(request);
    const { project, user } = currentProject(request, projectId);
    requireAdmin(user);
    let plan;
    try {
      plan = planReviewImport(body, project);
    } catch (error) {
      if (error instanceof ReviewImportError) throw new HttpError(error.status, error.message);
      throw error;
    }
    const { reviewers, skipped } = plan;
    const tasks = plan.tasks.map((config) => taskRecord(config));
    const version = reviewers.length || tasks.length
      ? commitProject(project, { reviewers: plan.allReviewers, tasks: [...project.tasks, ...tasks] })
      : project.version;
    sendJson(response, 200, { reviewers, tasks, skipped, version });
  }

  async function submitTask(request, response, projectId, id) {
    const body = await readJson(request);
    const { project, user } = currentProject(request, projectId);
    const previous = findTask(project, id);
    if (!previous.assigneeIds.includes(user.id)) throw new HttpError(403, '只有任务完成人可以修改此回复。');
    if (Object.hasOwn(body, 'placement')) throw new HttpError(400, '只能在新建任务时指定插入位置。');
    if (!Number.isInteger(body.revision)) throw new HttpError(400, '缺少任务版本。');
    if (body.revision !== previous.revision) {
      throw new HttpError(409, '该任务已有较新的版本，请先查看更新。', { task: publicTask(previous), version: project.version });
    }
    const task = { ...previous, revision: previous.revision + 1, updatedAt: new Date().toISOString() };
    if (Object.hasOwn(body, 'answer')) task.answer = optionalText(body.answer, '作者回复', 8_000_000);
    updateTaskAmendments(task, body);
    if (Object.hasOwn(body, 'citations')) task.citations = readCitations(body.citations);
    if (Object.hasOwn(body, 'status')) {
      if (!taskStatuses.includes(body.status)) throw new HttpError(400, '任务状态无效。');
      task.status = body.status;
    }
    saveTask(response, project, task, previous);
  }

  async function addComment(request, response, projectId, taskId) {
    const { text } = await readJson(request);
    const { project, user } = currentProject(request, projectId);
    findTask(project, taskId);
    const comment = { id: randomUUID(), taskId, authorId: user.id, text: requiredText(text, '评论内容', 12_000), createdAt: new Date().toISOString() };
    sendJson(response, 201, { comment, version: commitProject(project, { comments: [...project.comments, comment] }) });
  }

  function findRecord(records, id, label) {
    const record = records.find((item) => item.id === id);
    if (!record) throw new HttpError(404, `${label}不存在或已被移除。`);
    return record;
  }

  function replaceRecord(records, record, previous) {
    return previous ? records.map((item) => item.id === record.id ? record : item) : [...records, record];
  }

  async function saveMember(request, response, id) {
    const body = await readJson(request);
    const { user } = requireSession(request);
    requireAdmin(user);
    const previous = id && findRecord(state.members, id, '成员');
    const name = requiredText(body.name, '成员姓名', 80);
    const normalized = normalizeName(name);
    if (state.members.some((member) => member.id !== id && normalizeName(member.name) === normalized)) {
      throw new HttpError(409, '该姓名已被使用，请填写能区分同名成员的姓名。');
    }
    const { password } = body;
    const changePassword = !previous || (password !== undefined && password !== '');
    if (changePassword && !validPassword(password)) {
      throw new HttpError(400, `密码需包含 ${minimumPasswordLength}–256 个字符。`);
    }
    const member = {
      id: randomUUID(), role: 'member', color: memberColors[state.members.length % memberColors.length],
      ...previous,
      name,
      password: changePassword ? hashPassword(password) : previous.password,
    };
    let projects = state.projects;
    if (previous && previous.name !== member.name) {
      projects = projects.map((project) => canAccessProject(project, member)
        || project.comments.some((comment) => comment.authorId === member.id)
        ? { ...project, version: project.version + 1 }
        : project);
    }
    const version = commit({ members: replaceRecord(state.members, member, previous), projects });
    if (previous && changePassword) revokeUserSessions(member.id, user.id === member.id ? sessionKey(request) : undefined);
    if (member.role === 'admin') offerDemo = canOfferDemo();
    sendJson(response, previous ? 200 : 201, { member: publicMember(member), version });
  }

  function ensureReviewerKindRemains(project, reviewer) {
    const names = { cover: '投稿附信', editor: '编辑回复' };
    if (Object.hasOwn(names, reviewer.kind)
      && !project.reviewers.some((item) => item.id !== reviewer.id && item.kind === reviewer.kind)) {
      throw new HttpError(409, `工作区至少需要保留一个${names[reviewer.kind]}章节。`);
    }
  }

  async function saveReviewer(request, response, projectId, id) {
    const body = await readJson(request);
    const { project } = currentProject(request, projectId);
    const previous = id && findRecord(project.reviewers, id, '回复章节');
    const name = requiredText(body.name, '审稿人姓名', 100);
    const kind = body.kind ?? previous?.kind ?? 'reviewer';
    if (!['cover', 'editor', 'reviewer'].includes(kind)) throw new HttpError(400, '回复章节类型无效。');
    if (project.reviewers.some((item) => item.id !== id
      && (item.name.toLowerCase() === name.toLowerCase() || (kind === 'cover' && item.kind === kind)))) {
      throw new HttpError(409, '同名审稿人或附信章节已存在。');
    }
    if (previous && previous.kind !== kind) ensureReviewerKindRemains(project, previous);
    const reviewer = { id: id ?? randomUUID(), name, kind };
    const version = commitProject(project, { reviewers: replaceRecord(project.reviewers, reviewer, previous) });
    sendJson(response, previous ? 200 : 201, { reviewer, version });
  }

  async function saveType(request, response, projectId, id) {
    const body = await readJson(request);
    const { project } = currentProject(request, projectId);
    const previous = id && findRecord(project.types, id, '任务标签');
    const name = requiredText(body.name, '任务类型名', 40);
    const color = body.color ?? previous?.color ?? '#4c8070';
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/iu.test(color)) throw new HttpError(400, '请选择有效的标签颜色。');
    if (project.types.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, '该任务类型已存在。');
    }
    const type = { id: id ?? randomUUID(), name, color };
    const version = commitProject(project, { types: replaceRecord(project.types, type, previous) });
    sendJson(response, previous ? 200 : 201, { type, version });
  }

  function removeMember(id, user) {
    const member = findRecord(state.members, id, '成员');
    if (member.id === user.id) throw new HttpError(409, '无法删除当前登录的管理员账号。');
    if (member.role === 'admin' && !state.members.some((item) => item.id !== id && item.role === 'admin')) {
      throw new HttpError(409, '工作区至少需要保留一个管理员账号。');
    }
    if (state.projects.some((project) => isAssigned(project, id))) {
      throw new HttpError(409, '该成员仍有分配的任务，请先重新分配其任务。');
    }
    const projects = state.projects.map((project) => {
      if (!project.joinedMemberIds.includes(id) && !project.comments.some((comment) => comment.authorId === id)) return project;
      return {
        ...project, version: project.version + 1,
        joinedMemberIds: project.joinedMemberIds.filter((memberId) => memberId !== id),
        comments: project.comments.map((comment) => comment.authorId === id && !comment.authorName
          ? { ...comment, authorName: member.name }
          : comment),
      };
    });
    const version = commit({
      members: state.members.filter((item) => item.id !== id),
      projects,
    });
    revokeUserSessions(id);
    if (member.role === 'admin') offerDemo = canOfferDemo();
    return version;
  }

  function removeReviewer(project, id) {
    const reviewer = findRecord(project.reviewers, id, '回复章节');
    if (project.tasks.some((task) => task.reviewerId === id)) {
      throw new HttpError(409, '此回复章节仍有任务，请先将这些任务移至其他章节。');
    }
    ensureReviewerKindRemains(project, reviewer);
    return commitProject(project, { reviewers: project.reviewers.filter((item) => item.id !== id) });
  }

  function removeType(project, id) {
    findRecord(project.types, id, '任务标签');
    if (project.tasks.some((task) => task.typeId === id)) {
      throw new HttpError(409, '此标签仍用于现有任务，请先为这些任务选择其他标签。');
    }
    return commitProject(project, { types: project.types.filter((item) => item.id !== id) });
  }

  function uploadFile(request, response, url, projectId) {
    const filename = url.searchParams.get('name')?.split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001f\u007f]/gu, '');
    const name = requiredText(filename, '文件名', 250);
    const extension = extname(name).toLowerCase();
    const mime = fileTypes[extension] ?? 'application/octet-stream';
    const id = randomUUID();
    const address = join(filesDirectory, id);
    return stageUpload(request, response, filesDirectory, { label: '共享文件' }, ({ staging, size, header }) => {
      const { project, user } = currentProject(request, projectId);
      requireAdmin(user);
      if (!size) throw new HttpError(400, '请选择非空文件。');
      if ((extension === '.pdf' && !header.includes(Buffer.from('%PDF-')))
        || (extension === '.docx' && (size < 4 || header.readUInt32LE(0) !== 0x04034b50))) {
        throw new HttpError(400, '文件内容与扩展名不一致。');
      }

      const file = { id, name, mime, size, createdAt: new Date().toISOString() };
      renameSync(staging, address);
      let version;
      try {
        version = commitProject(project, { files: [file, ...project.files] });
      } catch (error) {
        rmSync(address, { force: true });
        throw error;
      }
      sendJson(response, 201, { file, version });
    });
  }

  function requireImageUploader(project, user) {
    if (!isAssigned(project, user.id)) throw new HttpError(403, '只有此项目的任务完成人可以上传回复图片。');
  }

  function uploadImage(request, response, projectId) {
    const directory = join(imagesDirectory, projectId);
    return stageUpload(request, response, imagesDirectory, { label: '图片', hash: createHash('sha256') }, async ({ staging, size, header, digest }) => {
      if (!size) throw new HttpError(400, '请选择非空图片。');
      let extension = imageExtension(header);
      if (!extension && /^\s*(?:<|$)/u.test(header.toString('utf8'))) {
        const valid = await isStaticSvg(createReadStream(staging), bytes => imageTypes[imageExtension(bytes)]);
        if (!valid) throw new HttpError(415, '请选择 UTF-8 编码的静态 SVG，移除脚本、动画和外部资源，并将位图嵌入文件。');
        extension = '.svg';
      }
      if (!extension) throw new HttpError(415, '请选择 PNG、JPEG、GIF、WebP、AVIF、BMP 或 SVG 图片。');

      const { project, user } = currentProject(request, projectId);
      requireImageUploader(project, user);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const address = join(directory, `${digest}${extension}`);
      const deduplicated = existsSync(address);
      if (!deduplicated) renameSync(staging, address);
      const url = `/api/projects/${encodeURIComponent(projectId)}/images/${digest}`;
      const image = { id: digest, mime: imageTypes[extension], size, url };
      sendJson(response, deduplicated ? 200 : 201, { image, deduplicated });
    });
  }

  function serveImage(request, response, url, projectId, id) {
    if (storedImageIdPattern.test(id)) {
      for (const [extension, mime] of Object.entries(imageTypes)) {
        const name = `${id}${extension}`;
        const address = join(imagesDirectory, projectId, name);
        const info = statSync(address, { throwIfNoEntry: false });
        if (!info?.isFile()) continue;
        response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        if (extension === '.svg') {
          response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        }
        return serveFile(request, response, url, { name, mime, size: info.size }, address);
      }
    }
    throw new HttpError(404, '图片不存在或已被移除。');
  }

  function serveFile(request, response, url, file, address = join(filesDirectory, file.id)) {
    if (!statSync(address, { throwIfNoEntry: false })?.isFile()) throw new HttpError(404, '共享文件不存在。');
    const mime = file.mime === 'text/plain' ? 'text/plain; charset=utf-8' : file.mime;
    const attachment = url.searchParams.get('download') === '1' || !inlineFileTypes.has(file.mime);
    const range = fileRange(request.headers.range, file.size);
    if (range === false) {
      response.writeHead(416, { 'Content-Range': `bytes */${file.size}` });
      response.end();
      return;
    }
    const headers = {
      'Cache-Control': 'private, no-store',
      'Content-Type': mime,
      'Content-Disposition': fileDisposition(file, attachment),
      'Accept-Ranges': 'bytes',
      'Content-Length': range ? range.end - range.start + 1 : file.size,
    };
    if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
    response.writeHead(range ? 206 : 200, headers);
    if (request.method === 'HEAD') response.end();
    else createReadStream(address, range || {}).on('error', () => response.destroy()).pipe(response);
  }

  async function previewLegacyWord(response, file) {
    if (file.mime !== 'application/msword') throw new HttpError(415, '此预览接口仅适用于 .doc 文件。');
    const { default: WordExtractor } = await import('word-extractor');
    const address = join(filesDirectory, file.id);
    if (!statSync(address, { throwIfNoEntry: false })?.isFile()) throw new HttpError(404, '共享文件不存在。');
    let document;
    try {
      document = await new WordExtractor().extract(address);
    } catch {
      throw new HttpError(422, '无法提取这个 Word 文件的正文，请下载后打开。');
    }
    sendJson(response, 200, { text: document.getBody() });
  }

  async function handleProject(request, response, url, user, projectId, route) {
    const [endpoint, id, action] = route;
    const method = request.method;
    if (!endpoint || route.length > 3 || (action && endpoint !== 'tasks' && endpoint !== 'files')) {
      throw new HttpError(404, '请求的资源不存在。');
    }
    const project = requireProject(projectId, user);
    if (endpoint === 'workspace' && method === 'GET' && !id) {
      return sendJson(response, 200, projectWorkspace(project, user));
    }
    if (endpoint === 'version' && method === 'GET' && !id) return sendJson(response, 200, { version: project.version });
    if (endpoint === 'dictionary' && !id) {
      if (method === 'GET') return sendJson(response, 200, { words: project.dictionary ?? [] });
      if (method === 'POST' || method === 'DELETE') return updateDictionary(request, response, projectId);
    }
    if (endpoint === 'ai' && method === 'POST' && (id === 'parse' || id === 'import')) {
      requireAdmin(user);
      if (id === 'parse') return parseReviewForProject(request, response, projectId);
      return importReviewForProject(request, response, projectId);
    }

    if (endpoint === 'tasks') {
      if (id && action === 'ai-reply' && method === 'POST') return replyForTask(request, response, projectId, id);
      if (id && action === 'comments' && method === 'POST') return addComment(request, response, projectId, id);
      if (id && !action && method === 'PATCH') return submitTask(request, response, projectId, id);
      requireAdmin(user);
      if ((!id && method === 'POST') || (id && !action && method === 'PUT')) return configureTask(request, response, projectId, id);
      if (id && !action && method === 'DELETE') {
        findTask(project, id);
        const version = commitProject(project, {
          tasks: project.tasks.filter((task) => task.id !== id),
          comments: project.comments.filter((comment) => comment.taskId !== id),
        });
        return sendJson(response, 200, { version });
      }
    }
    const adminActions = {
      reviewers: { save: saveReviewer, remove: removeReviewer },
      types: { save: saveType, remove: removeType },
    };
    if (Object.hasOwn(adminActions, endpoint)) {
      requireAdmin(user);
      const actions = adminActions[endpoint];
      if ((!id && method === 'POST') || (id && method === 'PUT')) return actions.save(request, response, projectId, id);
      if (id && method === 'DELETE') return sendJson(response, 200, { version: actions.remove(project, id) });
    }
    if (endpoint === 'images' && !action) {
      if (!id && method === 'POST') {
        requireImageUploader(project, user);
        return uploadImage(request, response, projectId);
      }
      if (id && (method === 'GET' || method === 'HEAD')) return serveImage(request, response, url, projectId, id);
    }
    if (endpoint === 'files') {
      if (!id && method === 'POST') {
        requireAdmin(user);
        return uploadFile(request, response, url, projectId);
      }
      const file = id && project.files.find((item) => item.id === id);
      if (!file) throw new HttpError(404, '共享文件不存在。');
      if (action === 'preview' && method === 'GET') return previewLegacyWord(response, file);
      if (action) throw new HttpError(404, '请求的资源不存在。');
      if (method === 'GET' || method === 'HEAD') return serveFile(request, response, url, file);
      if (method === 'DELETE') {
        requireAdmin(user);
        const version = commitProject(project, { files: project.files.filter((item) => item.id !== id) });
        try {
          rmSync(join(filesDirectory, file.id), { force: true });
        } catch (error) {
          console.error('Could not remove a deleted shared file from disk', error);
        }
        return sendJson(response, 200, { version });
      }
    }
    throw new HttpError(404, '请求的资源不存在。');
  }

  async function handle(request, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'SAMEORIGIN');
    const url = new URL(request.url, 'http://workspace.local');
    const method = request.method;
    if (!url.pathname.startsWith('/api/')) return serveAsset(request, response, url, staticDirectory);
    if (method !== 'GET' && method !== 'HEAD') verifyOrigin(request);
    const [endpoint, id, ...route] = url.pathname.slice('/api/'.length).split('/');
    if (route.some((segment) => !segment) || (endpoint !== 'projects' && route.length)) {
      throw new HttpError(404, '请求的资源不存在。');
    }

    if (endpoint === 'config' && method === 'GET' && !id) {
      return sendJson(response, 200, { demo: offerDemo, sessionDurationDays, publicOrigin: advertisedOrigin, sharedFileMaxBytes });
    }
    if (endpoint === 'login' && method === 'POST' && !id) return login(request, response);
    if (endpoint === 'logout' && method === 'POST' && !id) {
      sessions.delete(sessionKey(request));
      setSessionCookie(request, response, '', 0);
      return sendJson(response, 200, { ok: true });
    }

    const { user, expires } = requireSession(request);
    if (endpoint === 'session' && method === 'GET' && !id) return sendJson(response, 200, publicSession(user, expires));
    if (endpoint === 'ai' && (id === 'settings' || id === 'prompt')) {
      requireAdmin(user);
      return manageAiSettings(request, response, id === 'prompt' ? aiSettings.prompt : aiSettings);
    }
    if (endpoint === 'members') {
      requireAdmin(user);
      if (!id && method === 'GET') return sendJson(response, 200, { members: state.members.map(publicMember), version: state.version });
      if ((!id && method === 'POST') || (id && method === 'PUT')) return saveMember(request, response, id || undefined);
      if (id && method === 'DELETE') return sendJson(response, 200, { version: removeMember(id, user) });
    }
    if (endpoint === 'projects') {
      if (!id && !route.length && method === 'GET') {
        const projects = state.projects.filter((project) => canAccessProject(project, user)).map((project) => publicProject(project, user));
        return sendJson(response, 200, { projects });
      }
      if (!id && !route.length && method === 'POST') {
        requireAdmin(user);
        return createProject(request, response);
      }
      if (id === 'join' && !route.length && method === 'POST') return joinProject(request, response);
      if (id && !route.length && (method === 'PATCH' || method === 'DELETE')) {
        requireAdmin(user);
        return manageProject(request, response, id);
      }
      if (id && route.length) return handleProject(request, response, url, user, id, route);
    }
    throw new HttpError(404, '请求的资源不存在。');
  }

  return createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent || response.destroyed) return response.destroy();
      if (error instanceof HttpError) return sendJson(response, error.status, { error: error.message, ...error.details });
      if (error instanceof AiReviewError) return sendJson(response, error.status, { error: error.message });
      if (error instanceof URIError) return sendJson(response, 400, { error: '文件路径无效。' });
      console.error(error);
      return sendJson(response, 500, { error: '暂时无法处理该请求，请重试。' });
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 4174);
  createWorkspaceServer().listen(port, host, () => console.log(`Revision workspace listening on http://${host}:${port}`));
}
