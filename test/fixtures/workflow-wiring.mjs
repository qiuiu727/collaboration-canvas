export function workflowWiring(input, output = input, inputPort = 'workflow-in', outputPort = 'out') {
  return { input:{nodeId:input,portId:inputPort}, output:{nodeId:output,portId:outputPort} };
}

export function wireWorkflow(project, input, output = input, mode = project.workflowMode ?? 'single') {
  return {
    ...project,
    nodes:project.nodes.map(node => node.id === input ? {
      ...node, inputs:[...new Set([...(node.inputs ?? ['in']), 'workflow-in'])],
    } : node),
    workflowConnections:{ ...project.workflowConnections, [mode]:workflowWiring(input, output) },
  };
}
