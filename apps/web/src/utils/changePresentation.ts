import type { ChangeEvent } from '../types';

type ChangeDescription = Pick<ChangeEvent, 'type' | 'description' | 'fromDepartments' | 'toDepartments'>;

// Render both historical and new events from their structured department data.
export function formatChangeDescription(change: ChangeDescription): string {
  if (change.type !== 'person_added' && change.type !== 'person_removed') {
    return change.description;
  }

  const added = change.type === 'person_added';
  const departments = added ? change.toDepartments : change.fromDepartments;
  const paths = [...new Set((departments || [])
    .map((department) => department.deptPath || department.deptName)
    .filter(Boolean))];

  return `${added ? '入职部门' : '离职前部门'}：${paths.join('、') || '未记录'}`;
}
