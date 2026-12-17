import { randomBytes, randomUUID } from 'node:crypto';
import { sampleNotes, samplePdf, sampleWord } from './sample-files.mjs';

const project = {
  title: 'A scalable framework for spatial transcriptomics analysis',
  round: '第一轮返修',
};

export const demoPeople = [
  { id: 'u-lin', name: '林知夏', role: 'admin', color: '#336b5a' },
  { id: 'u-chen', name: '陈宇航', role: 'member', color: '#6575a0' },
  { id: 'u-zhou', name: '周柚宁', role: 'member', color: '#9b745b' },
  { id: 'u-xu', name: '许一诺', role: 'member', color: '#9379a5' },
];

const reviewers = [
  { id: 'cover', name: 'Cover Letter', kind: 'cover' },
  { id: 'editor', name: 'Editor', kind: 'editor' },
  { id: 'reviewer-1', name: 'Reviewer 1', kind: 'reviewer' },
  { id: 'reviewer-2', name: 'Reviewer 2', kind: 'reviewer' },
];

const types = [
  { id: 'type-summary', name: '总评', color: '#7866a0' },
  { id: 'type-text', name: '改文字', color: '#4975a0' },
  { id: 'type-figure', name: '改图表', color: '#ab7140' },
  { id: 'type-experiment', name: '补实验', color: '#4c8070' },
  { id: 'type-document', name: '补文档', color: '#7a7966' },
];

const tasks = [
  {
    id: 'task-cover', reviewerId: 'cover', typeId: 'type-summary',
    prompt: 'Address the handling editor, identify the manuscript, describe the main revisions, and close with the corresponding author’s details.',
    assigneeIds: ['u-lin'], status: 'done',
    answer: '<p>Dear Handling Editor,</p><p>Thank you for giving us the opportunity to revise our manuscript, “A scalable framework for spatial transcriptomics analysis.” We have addressed the reviewers’ questions and updated the figures and accompanying documentation. A point-by-point response and the revised manuscript are enclosed.</p><p>Sincerely,</p><p>Zhixia Lin, on behalf of all authors</p>',
  },
  {
    id: 'task-editor-summary', reviewerId: 'editor', typeId: 'type-summary',
    prompt: 'Please respond to the reviewers in a point-by-point letter and identify the corresponding changes in the revised manuscript.',
    assigneeIds: ['u-lin', 'u-xu'], status: 'done',
    answer: '<p>Thank you for the guidance. We provide a point-by-point response below and identify the locations of changes in the revised manuscript.</p>',
  },
  {
    id: 'task-r1-summary', reviewerId: 'reviewer-1', typeId: 'type-summary',
    prompt: 'The manuscript presents a scalable framework for analyzing large spatial transcriptomics datasets. The study is clearly motivated, and the results suggest that the approach can reduce computational costs while preserving biologically meaningful spatial patterns. Several aspects of the benchmarking and figure presentation would benefit from further clarification.',
    assigneeIds: ['u-lin', 'u-chen'], status: 'in-progress',
    answer: '<p>Thank you for your thoughtful evaluation and for recognizing the value of a scalable framework for spatial transcriptomics analysis.</p><p>We have revised the manuscript to clarify the benchmarking protocol and improve the presentation of the main figures. Our point-by-point responses appear below.</p>',
    location: 'Methods, section 2.3',
    amendment: '<p>We now describe the evaluation datasets, baseline selection criteria and the metrics used to compare methods.</p>',
  },
  {
    id: 'task-r1-methods', reviewerId: 'reviewer-1', typeId: 'type-experiment',
    prompt: 'The benchmarking section would benefit from additional baseline methods and a clearer explanation of how model parameters were selected.',
    assigneeIds: ['u-chen'], status: 'todo',
    suggestion: '汇总新增对照方法、统一数据集与评估指标，再填写对应的图表编号。',
  },
  {
    id: 'task-r1-figures', reviewerId: 'reviewer-1', typeId: 'type-figure',
    commentLevel: 'minor',
    prompt: 'Please add the missing color scales and use consistent labels for equivalent groups across the main figures.',
    assigneeIds: ['u-zhou'], status: 'done',
    answer: [
      '<p>Thank you for pointing this out. All four panels in Figure 2 now use a labeled color bar and the same 0–1 scale. Spatial groups are identified by both color and text, following the <a href="https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html">W3C guidance on the use of color</a><sup><a href="#ref-1">[1]</a></sup>.</p>',
      '<p>Rebuttal Table 1 summarizes the checks recorded during revision<sup><a href="#ref-2">[2]</a></sup>.</p>',
      '<table>',
      '<caption>Rebuttal Table 1. Figure 2 consistency checks</caption>',
      '<thead><tr><th scope="col">Check</th><th scope="col">Original</th><th scope="col">Revised</th></tr></thead>',
      '<tbody>',
      '<tr><th scope="row">Panels with a labeled color bar</th><td>1 of 4</td><td>4 of 4</td></tr>',
      '<tr><th scope="row">Panels on a common 0–1 scale</th><td>2 of 4</td><td>4 of 4</td></tr>',
      '<tr><th scope="row">Panels with consistent group names</th><td>2 of 4</td><td>4 of 4</td></tr>',
      '</tbody>',
      '</table>',
    ].join(''),
    location: 'Revised manuscript, p. 8, Figure 2a–d legend',
    amendment: '<p>Color bars show normalized scores on the same 0–1 scale in panels a–d. Each spatial group is identified by a consistent name and color across panels.</p>',
    citations: [
      {
        id: 'figure-accessibility',
        text: 'W3C Web Accessibility Initiative. Understanding Success Criterion 1.4.1: Use of Color. WCAG 2.2.',
        url: 'https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html',
      },
      {
        id: 'figure-audit',
        text: 'Revision team. Figure 2 annotation checklist. Illustrative internal revision record.',
        url: '',
      },
    ],
  },
  {
    id: 'task-r1-data', reviewerId: 'reviewer-1', typeId: 'type-document',
    prompt: 'Please provide a clear explanation of where readers can access the datasets and the analysis scripts.',
    assigneeIds: ['u-xu'], status: 'todo',
  },
  {
    id: 'task-r2-summary', reviewerId: 'reviewer-2', typeId: 'type-summary',
    prompt: 'This work addresses a relevant computational challenge. Please clarify the scope of the method and discuss how it performs on smaller datasets.',
    assigneeIds: ['u-lin', 'u-zhou'], status: 'todo',
  },
  {
    id: 'task-r2-limitations', reviewerId: 'reviewer-2', typeId: 'type-text',
    prompt: 'Please outline limitations related to dataset size, preprocessing, and changes in measurement resolution.',
    assigneeIds: ['u-lin', 'u-chen'], status: 'in-progress',
    suggestion: 'Consider adding a short paragraph to the Discussion that defines the conditions under which the workflow was evaluated.',
  },
];

const comments = [
  { id: 'comment-1', taskId: 'task-r1-summary', authorId: 'u-chen', text: '总回复里的对比实验细节可以等对照方法统计完成后统一更新。' },
  { id: 'comment-2', taskId: 'task-r1-summary', authorId: 'u-zhou', text: '图 2 的标注已更新，提交前可以再核对图注中的分组名称。' },
];

export const demoFiles = [
  { id: 'file-manuscript', name: 'Revised_Manuscript.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: sampleWord() },
  { id: 'file-decision', name: 'Decision_Letter.pdf', mime: 'application/pdf', body: samplePdf() },
  { id: 'file-notes', name: 'Revision_Notes.txt', mime: 'text/plain', body: sampleNotes() },
];

export function newProject({ id = randomUUID(), title, round }) {
  return {
    id, title, round, version: 1, shareToken: randomBytes(32).toString('base64url'),
    joinedMemberIds: [], reviewers: reviewers.slice(0, 2), types, tasks: [], comments: [], files: [],
  };
}

export function seedWorkspace({ demo, adminName, adminPassword, hashPassword }) {
  const now = Date.now();
  const admin = { ...demoPeople[0], name: adminName };
  const members = (demo ? [admin, ...demoPeople.slice(1)] : [admin]).map((person, index) => ({
    ...person,
    password: hashPassword(index === 0 ? adminPassword : 'demo1234'),
  }));

  if (!demo) return { version: 1, demo, members, projects: [] };

  const seededProject = {
    ...newProject({ id: 'demo-project', ...project }),
    reviewers,
    tasks: tasks.map((task, index) => ({
      answer: '', amendment: '', location: '', suggestion: '', citations: [], commentLevel: 'main',
      ...task, revision: 1, updatedAt: new Date(now - (index + 1) * 3_600_000).toISOString(),
    })),
    comments: comments.map((comment, index) => ({
      ...comment, createdAt: new Date(now - (index + 1) * 900_000).toISOString(),
    })),
    files: demoFiles.map(({ body, ...file }, index) => ({
      ...file, size: body.length, createdAt: new Date(now - (index + 1) * 86_400_000).toISOString(),
    })),
  };
  return { version: 1, demo, members, projects: [seededProject] };
}
