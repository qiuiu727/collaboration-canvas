export const maxBranchPorts = 8;

export function missingBranchCondition(project) {
  return project?.edges?.find(edge => edge.branchOf && !edge.condition?.trim());
}

export function branchConditionProblem(project) {
  const branch = missingBranchCondition(project);
  if (!branch) return '';
  const target = project.nodes.find(node => node.id === branch.to);
  return '请先设置前往「' + (target?.title || '下游节点') + '」的分支条件。';
}
