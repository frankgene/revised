import { randomUUID } from 'node:crypto';

export const reviewImportLimits = Object.freeze({ groups: 40, tasks: 500, name: 100, prompt: 80_000 });

export class ReviewImportError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nameKey(name) {
  return name.trim().normalize('NFKC').toLowerCase();
}

function promptKey(prompt) {
  return prompt.trim().replace(/\r\n?/gu, '\n');
}

function readText(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new ReviewImportError(`请填写${label}（最多 ${max} 字符）。`);
  }
  return value.trim();
}

export function planReviewImport(input, project) {
  if (!Array.isArray(input.groups) || !input.groups.length || input.groups.length > reviewImportLimits.groups) {
    throw new ReviewImportError(`请选择 1–${reviewImportLimits.groups} 个审稿意见分组。`);
  }

  const allReviewers = [...project.reviewers];
  const changedReviewers = new Map();
  const batchNames = new Map();
  const typeIds = new Set(project.types.map((type) => type.id));
  const seenPrompts = new Map();
  for (const task of project.tasks) {
    if (!seenPrompts.has(task.reviewerId)) seenPrompts.set(task.reviewerId, new Set());
    if (typeof task.prompt === 'string') seenPrompts.get(task.reviewerId).add(promptKey(task.prompt));
  }

  const tasks = [];
  let suppliedTasks = 0;
  let skipped = 0;

  for (const group of input.groups) {
    if (!isRecord(group) || !['editor', 'reviewer'].includes(group.kind)) {
      throw new ReviewImportError('导入分组必须是编辑或审稿人章节。');
    }
    if (!Array.isArray(group.tasks) || !group.tasks.length) throw new ReviewImportError('每个导入分组至少需要一条原文。');
    suppliedTasks += group.tasks.length;
    if (suppliedTasks > reviewImportLimits.tasks) {
      throw new ReviewImportError(`每次最多导入 ${reviewImportLimits.tasks} 条审稿意见。`);
    }

    const name = readText(group.name, reviewImportLimits.name, '章节名称');
    if (/[\r\n]/u.test(name)) throw new ReviewImportError('章节名称不能换行。');
    const keyName = nameKey(name);
    const namesakes = allReviewers.filter((reviewer) => nameKey(reviewer.name) === keyName);
    let reviewer;
    if (Object.hasOwn(group, 'reviewerId')) {
      if (typeof group.reviewerId !== 'string' || !group.reviewerId) {
        throw new ReviewImportError('请选择有效的回复章节。');
      }
      const index = allReviewers.findIndex((record) => record.id === group.reviewerId);
      reviewer = allReviewers[index];
      if (!reviewer || reviewer.kind !== group.kind) {
        throw new ReviewImportError('所选章节必须是当前项目中相同类型的章节。');
      }
      if (namesakes.some((record) => record.id !== reviewer.id)) {
        throw new ReviewImportError('此章节名称已被其他章节使用。', 409);
      }
      if (batchNames.has(reviewer.id) && batchNames.get(reviewer.id) !== name) {
        throw new ReviewImportError('同一批导入为同一个章节指定了不同名称。', 409);
      }
      if (reviewer.name !== name) {
        reviewer = { ...reviewer, name };
        allReviewers[index] = reviewer;
        changedReviewers.set(reviewer.id, reviewer);
      }
    } else {
      if (namesakes.length > 1 || (namesakes.length === 1 && namesakes[0].kind !== group.kind)) {
        throw new ReviewImportError('此章节名称已被其他章节使用。', 409);
      }
      reviewer = namesakes[0];
      if (!reviewer) {
        reviewer = { id: randomUUID(), name, kind: group.kind };
        allReviewers.push(reviewer);
        changedReviewers.set(reviewer.id, reviewer);
      }
    }
    batchNames.set(reviewer.id, reviewer.name);

    if (!seenPrompts.has(reviewer.id)) seenPrompts.set(reviewer.id, new Set());
    const sectionPrompts = seenPrompts.get(reviewer.id);
    for (const entry of group.tasks) {
      if (!isRecord(entry)) throw new ReviewImportError('审稿意见格式无效。');
      const prompt = readText(entry.prompt, reviewImportLimits.prompt, '审稿意见原文');
      if (!typeIds.has(entry.typeId)) throw new ReviewImportError('请选择当前项目中的任务标签。');
      if (!['main', 'minor'].includes(entry.commentLevel)) throw new ReviewImportError('审稿意见级别无效。');

      const key = promptKey(prompt);
      if (sectionPrompts.has(key)) {
        skipped++;
        continue;
      }
      sectionPrompts.add(key);
      tasks.push({ reviewerId: reviewer.id, typeId: entry.typeId, commentLevel: entry.commentLevel, prompt, assigneeIds: [] });
    }
  }

  return { allReviewers, reviewers: [...changedReviewers.values()], tasks, skipped };
}
