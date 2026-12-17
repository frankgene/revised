export const commentLevels = { main: 'Main comments', minor: 'Minor comments' }

export function taskLevel(task, reviewer, type) {
  if (reviewer?.kind === 'cover' || task.typeId === 'type-summary' || type?.name === '总评') return ''
  return task.commentLevel === 'minor' ? 'minor' : 'main'
}

// Active task selection only controls navigation and comments, never visibility.
export function filterLetterGroups({ groups, levels }, { assigneeId, typeId = 'all', level = 'all' } = {}) {
  return groups.map(group => ({
    ...group,
    items: group.all.filter(task =>
      (!assigneeId || task.assigneeIds.includes(assigneeId)) &&
      (typeId === 'all' || task.typeId === typeId) &&
      (level === 'all' || levels[task.id] === level)
    ),
  })).filter(group => group.items.length)
}

// Compute numbers from the entire letter. A member or type filter only hides rows.
export function buildLetter(reviewers, tasks, typeMap) {
  const labels = {}
  const captions = {}
  const levels = {}
  const order = ['cover', 'editor', 'reviewer']
  const groups = [...reviewers].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
  const byReviewer = new Map(groups.map(group => [group.id, []]))
  for (const task of tasks) byReviewer.get(task.reviewerId)?.push(task)

  const sections = groups.map(group => {
    const parts = { '': [], main: [], minor: [] }
    for (const task of byReviewer.get(group.id)) {
      const level = taskLevel(task, group, typeMap[task.typeId])
      levels[task.id] = level
      parts[level].push(task)
    }
    const all = []
    for (const [level, items] of Object.entries(parts)) {
      items.forEach((task, index) => {
        all.push(task)
        const number = index + 1
        if (!level) {
          const suffix = items.length > 1 ? ' ' + number : ''
          if (group.kind === 'cover') {
            labels[task.id] = group.name + suffix
          } else {
            captions[task.id] = 'Summary' + suffix
            labels[task.id] = group.name + ' · ' + captions[task.id]
          }
        } else {
          captions[task.id] = 'Comment ' + number + ':'
          labels[task.id] = group.name + ' · ' + (level === 'minor' ? 'Minor ' : 'Main ') + number
        }
      })
    }
    return { ...group, all }
  })
  return { groups: sections, labels, captions, levels }
}
