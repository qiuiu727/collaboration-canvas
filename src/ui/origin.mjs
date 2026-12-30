export function isControlEdge(edge) {
  return edge.kind === 'control-in' || edge.kind === 'control-out';
}

export function sessionReference(node) {
  return node.sessionId ?? node.id;
}

export function workflowInputProblem(project) {
  if (project?.workflowMode !== 'goal') return '';
  const missing = [];
  if (!project.nodes?.some(node => node.type === 'session' && node.id === project.controllerId)) missing.push('总控会话');
  if (typeof project.goal !== 'string' || !project.goal.trim()) missing.push('项目目标');
  if (typeof project.goalCriteria !== 'string' || !project.goalCriteria.trim()) missing.push('完成标准');
  return missing.length ? '请先填写或选择' + missing.join('、') + '，再开始面向目标工作流。' : '';
}

export function workflowConnectionsFor(project) {
  const mode = project?.workflowMode === 'goal' ? 'goal' : 'single';
  return project?.workflowConnections?.[mode] ?? {};
}

export function workflowBoundSession(project, direction) {
  const binding = workflowConnectionsFor(project)[direction];
  if (!binding || typeof binding.nodeId !== 'string' || typeof binding.portId !== 'string') return null;
  const node = project.nodes?.find(item => item.id === binding.nodeId && item.type === 'session');
  if (!node || (project.workflowMode === 'goal' && node.id !== project.controllerId)) return null;
  const input = direction === 'input';
  const ports = input ? (node.inputs ?? ['in']) : (node.outputs ?? ['out']);
  if (!ports.includes(binding.portId)) return null;
  if (input && project.edges?.some(edge => !isControlEdge(edge) && edge.to === node.id
    && (edge.toPort ?? 'in') === binding.portId)) return null;
  return node;
}

export function workflowConnectionProblem(project) {
  if (!project) return '';
  const input = workflowBoundSession(project, 'input');
  const output = workflowBoundSession(project, 'output');
  if (!input || !output) {
    const missing = !input && !output ? '输入和输出' : !input ? '输入' : '输出';
    return '请先连接工作流' + missing + '。';
  }
  if (project.workflowMode !== 'goal' && !workflowParticipants(project, input.id).some(node => node.id === output.id)) {
    return '工作流输入无法到达已连接的输出节点「' + (output.title || '会话') + '」。请检查两端之间的连线。';
  }
  return '';
}

export function chooseOrigin(project, explicitId = '') {
  const connected = workflowBoundSession(project, 'input')?.id;
  return connected && (!explicitId || explicitId === connected) ? connected : null;
}

export function workflowParticipants(project, originId = chooseOrigin(project)) {
  const origin = project?.nodes?.find(node => node.type === 'session' && node.id === originId);
  if (!origin) return [];
  const outgoing = new Map(project.nodes.map(node => [node.id, []]));
  const sessions = new Set(project.nodes.filter(node => node.type === 'session').map(node => node.id));
  const pending = [origin.id];
  for (const edge of project.edges ?? []) {
    if (!isControlEdge(edge)) {
      outgoing.get(edge.from)?.push(edge.to);
    } else if (project.workflowMode === 'goal') {
      if (edge.kind === 'control-out' && edge.from === origin.id && sessions.has(edge.to)) pending.push(edge.to);
      if (edge.kind === 'control-in' && edge.to === origin.id && sessions.has(edge.from)) pending.push(edge.from);
    }
  }

  const reachable = new Set();
  for (const id of pending) {
    if (reachable.has(id)) continue;
    reachable.add(id);
    pending.push(...(outgoing.get(id) ?? []));
  }
  return [origin, ...project.nodes.filter(node => node.type === 'session' && node !== origin && reachable.has(node.id))];
}
