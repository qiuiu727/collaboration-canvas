import { maxBranchPorts } from './branches.mjs';
import { workflowConnectionsFor } from './origin.mjs';

const paletteType = 'application/x-collab-node';
const nodeWidth = 252;
const nodeHeight = 174;
const portSpacing = 25;
const maxPorts = 120;
const maxEdges = 300;
const conditionLimit = 500;
const controllerTop = 38;
const svgNamespace = 'http://www.w3.org/2000/svg';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const minScale = 0.45;
const maxScale = 1.5;
const transferLegMs = 1050;
const transferRecencyMs = 4500;

const icons = {
  graph: '<path d="M6 6h12M6 6v12m12-12v12M6 18h12"/><rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="15" y="3" width="6" height="6" rx="1.5"/><rect x="3" y="15" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/>',
  goal: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".7"/>',
  prompt: '<path d="M7 3.5h7l4 4V20H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 4v4h4m-9 4h6m-6 4h6"/>',
  codex: '<use href="#i-codex"/>',
  antigravity: '<use href="#i-antigravity"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  fit: '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  link: '<path d="m10 13 4-4m-5.5 6.5-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0m1 9a3.5 3.5 0 0 0 5 0l4-4a3.5 3.5 0 0 0-5-5l-1 1"/>',
  pencil: '<path d="m15 5 4 4M4 20l5-.9 11-11a2.8 2.8 0 0 0-4-4l-11 11L4 20Z"/>',
  trash: '<path d="M4 7h16m-10 0V4h4v3m4 0-1 13H7L6 7m4 4v5m4-5v5"/>',
  input: '<path d="M7 7h9v10H7m-4-5h8m-3-3 3 3-3 3m11-7v4m-2-2h4"/>',
  output: '<path d="M7 7h9v10H7m4-5h9m-3-3 3 3-3 3M4 4v4M2 6h4"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>'
};

const kindInfo = {
  goal: { label: '项目目标', title: '项目目标', field: '目标', color: 'blue', icon: 'goal' },
  prompt: { label: '提示词', title: '提示词', field: '提示词内容', color: 'amber', icon: 'prompt' },
  codex: { label: '会话', title: 'Codex', field: '会话分工', color: 'blue', icon: 'codex' },
  antigravity: { label: '会话', title: '反重力', field: '会话分工', color: 'teal', icon: 'antigravity' }
};

function icon(name, size = 18) {
  return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + '</svg>';
}

function info(node) {
  return kindInfo[node.type === 'session' ? node.provider : node.type] ?? kindInfo.codex;
}

function point(value) {
  return Number.isFinite(value) ? value : 0;
}

function inputPorts(node) {
  return node.inputs ?? (node.type === 'session' ? ['in'] : []);
}

function outputPorts(node) {
  return node.outputs ?? ['out'];
}

function heightOf(node) {
  return nodeHeight + Math.max(0, Math.max(inputPorts(node).length, outputPorts(node).length) - 5) * portSpacing;
}

function portY(node, ports, port) {
  return heightOf(node) / 2 + (Math.max(0, ports.indexOf(port)) - (ports.length - 1) / 2) * portSpacing;
}

function edgePath(start, end) {
  const span = end.x - start.x;
  const reach = span >= 0 ? Math.min(120, span * 0.55) : Math.max(44, Math.min(140, -span * 0.5));
  return 'M ' + start.x + ' ' + start.y + ' C ' + (start.x + reach) + ' ' + start.y + ', ' + (end.x - reach) + ' ' + end.y + ', ' + end.x + ' ' + end.y;
}

function firstGlyph(title) {
  return graphemes.segment(title.trim())[Symbol.iterator]().next().value?.segment || '会';
}

function isControl(edge) {
  return edge.kind === 'control-in' || edge.kind === 'control-out';
}

function branchPath(start, end, self) {
  if (!self && end.x >= start.x) return edgePath(start, end);
  const height = Math.min(start.y, end.y) - 108;
  return 'M ' + start.x + ' ' + start.y + ' C ' + (start.x + 75) + ' ' + start.y + ', '
    + (start.x + 75) + ' ' + height + ', ' + start.x + ' ' + height + ' L ' + end.x + ' ' + height
    + ' C ' + (end.x - 75) + ' ' + height + ', ' + (end.x - 75) + ' ' + end.y + ', ' + end.x + ' ' + end.y;
}

function controlPath(start, end, direction) {
  const reach = Math.max(30, Math.min(145, Math.abs(end.y - start.y) * 0.62));
  return 'M ' + start.x + ' ' + start.y + ' C ' + start.x + ' ' + (start.y + reach * direction) + ', '
    + end.x + ' ' + (end.y - reach * direction) + ', ' + end.x + ' ' + end.y;
}

function makesCycle(edges, from, to) {
  const pending = [to];
  const seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (current === from) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of edges) {
      if (!isControl(edge) && !edge.condition && !edge.branchOf && edge.from === current) pending.push(edge.to);
    }
  }
  return false;
}

export function createCanvas(host, { onChange, onSelect, onEditGoal, onEditWorkflowPrompt, onViewWorkflowOutput, onRenameSession, resolveSession, resolveSessionNumber, notify } = {}) {
  const markerId = 'canvas-arrow-' + crypto.randomUUID();
  const selectedMarkerId = markerId + '-selected';
  const branchMarkerId = markerId + '-branch';
  const controlInMarkerId = markerId + '-control-in';
  const controlOutMarkerId = markerId + '-control-out';
  const anchorPromptMarkerId = markerId + '-input';
  const anchorOutputMarkerId = markerId + '-output';
  const marker = (id, color) => '<marker id="' + id + '" viewBox="0 0 10 10" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M 1 1.5 L 9 5 L 1 8.5 Z" fill="' + color + '"/></marker>';
  host.innerHTML =
    '<section class="canvas-editor" aria-label="流程画布">' +
      '<div class="canvas-toolbar">' +
        '<div class="canvas-tools" aria-label="项目工具">' +
          '<button type="button" data-add="goal">' + icon('goal', 17) + '<span>设置项目目标</span></button>' +
          '<button type="button" data-add="prompt">' + icon('plus', 16) + '<span>新增提示词</span></button>' +
        '</div>' +
      '</div>' +
      '<div class="canvas-viewport" aria-label="节点工作区" tabindex="-1">' +
        '<div class="canvas-scene">' +
          '<svg class="canvas-edges" xmlns="http://www.w3.org/2000/svg" aria-label="有向连线">' +
            '<defs>' +
              '<marker id="' + markerId + '" viewBox="0 0 10 10" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M 1 1.5 L 9 5 L 1 8.5 Z" fill="#86a8dc"/></marker>' +
              '<marker id="' + selectedMarkerId + '" viewBox="0 0 10 10" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M 1 1.5 L 9 5 L 1 8.5 Z" fill="#abc6ff"/></marker>' +
              marker(branchMarkerId, '#f4bc70') + marker(controlInMarkerId, '#75cfc1') + marker(controlOutMarkerId, '#c2a9ff') +
            '</defs>' +
            '<g class="canvas-edge-layer"></g><g class="canvas-transfer-layer" aria-hidden="true"></g>' +
          '</svg>' +
          '<div class="canvas-nodes"></div>' +
        '</div>' +
        '<div class="canvas-boundary">' +
          '<svg class="canvas-boundary-links" aria-label="工作流输入输出连线">' + marker(anchorPromptMarkerId, '#e78286') + marker(anchorOutputMarkerId, '#77d7ac')
            + '<g></g><g class="canvas-transfer-layer" aria-hidden="true"></g></svg>' +
          '<button class="canvas-boundary-port boundary-prompt" type="button" data-boundary="prompt" aria-label="输入" title="输入"></button>' +
          '<button class="canvas-boundary-port boundary-output" type="button" data-boundary="output" aria-label="输出" title="输出"></button>' +
          '<button class="canvas-boundary-port boundary-goal" type="button" data-boundary="goal" aria-label="目标输入" title="目标输入" hidden></button>' +
          '<button class="canvas-boundary-port boundary-result" type="button" data-boundary="result" aria-label="完成输出" title="完成输出" hidden></button>' +
        '</div>' +
        '<div class="canvas-controller-placeholder" data-controller-placeholder tabindex="-1" role="group" aria-label="需要设置总控" hidden>' +
          '<div class="canvas-controller-placeholder-icon">' + icon('goal', 22) + '</div>' +
          '<div><strong>需要设置总控</strong><span>将左侧已接入的会话拖到这里</span></div>' +
        '</div>' +
        '<div class="canvas-context-menu" role="menu" aria-label="画布操作" hidden>' +
          '<button type="button" role="menuitem" data-action="context-add-input">' + icon('input', 17) + '新增输入口</button>' +
          '<button type="button" role="menuitem" data-action="context-add-output">' + icon('output', 17) + '新增输出口</button>' +
          '<button type="button" role="menuitem" data-action="context-rename" hidden>' + icon('pencil', 17) + '重命名会话节点</button>' +
          '<button type="button" role="menuitem" data-action="context-duplicate-session" hidden>' + icon('plus', 17) + '再添加一个节点</button>' +
          '<button type="button" role="menuitem" data-action="context-control-in" hidden>' + icon('input', 17) + '连入总控输入</button>' +
          '<button type="button" role="menuitem" data-action="context-control-out" hidden>' + icon('output', 17) + '连入总控输出</button>' +
          '<button type="button" role="menuitem" data-action="context-branch-add" hidden>' + icon('plus', 17) + '增加分支</button>' +
          '<button type="button" role="menuitem" data-action="context-branch-edit" hidden>' + icon('pencil', 17) + '<span></span></button>' +
          '<button type="button" role="menuitem" data-action="context-branch-remove" hidden>' + icon('trash', 17) + '删除分支口</button>' +
          '<button type="button" role="menuitem" class="canvas-context-remove" data-action="context-remove">' + icon('trash', 17) + '<span></span></button>' +
        '</div>' +
        '<div class="canvas-empty" hidden>' + icon('graph', 27) +
          '<strong>从一个节点开始</strong><span>从左侧拖入节点，或用上方按钮添加。</span>' +
        '</div>' +
      '</div>' +
      '<div class="canvas-footer">' +
        '<div class="canvas-footer-text"><span class="canvas-count"></span><span class="canvas-selection"></span></div>' +
        '<div class="canvas-hint" role="status"><span class="canvas-hint-icon">' + icon('link', 16) + '</span><span class="canvas-hint-text"></span></div>' +
        '<div class="canvas-footer-actions">' +
          '<button type="button" data-action="remove" title="移除所选" aria-label="移除所选" hidden>' + icon('trash', 17) + '</button>' +
          '<div class="canvas-zoom" aria-label="缩放">' +
            '<button type="button" data-action="zoom-out" title="缩小" aria-label="缩小">' + icon('minus', 16) + '</button>' +
            '<span class="canvas-scale">100%</span>' +
            '<button type="button" data-action="zoom-in" title="放大" aria-label="放大">' + icon('plus', 16) + '</button>' +
            '<button type="button" data-action="fit" title="适应画布" aria-label="适应画布">' + icon('fit', 17) + '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<dialog class="canvas-dialog" aria-labelledby="' + markerId + '-dialog-title">' +
        '<form class="canvas-form">' +
          '<div class="canvas-dialog-head"><div class="canvas-dialog-icon"></div><h2 id="' + markerId + '-dialog-title"></h2><button type="button" class="canvas-dialog-close" aria-label="关闭">' + icon('close') + '</button></div>' +
          '<label class="canvas-field-title">名称<input name="title" required maxlength="120"></label>' +
          '<label class="canvas-field-text"><span class="canvas-field-label"></span><textarea name="text" rows="6" maxlength="6000"></textarea></label>' +
          '<div class="canvas-dialog-actions"><button type="button" data-dialog="cancel">取消</button><button type="submit" class="canvas-primary">保存</button></div>' +
        '</form>' +
      '</dialog>' +
      '<dialog class="canvas-dialog canvas-branch-dialog" aria-labelledby="' + markerId + '-branch-title">' +
        '<form class="canvas-form">' +
          '<div class="canvas-dialog-head"><div class="canvas-dialog-icon">' + icon('link', 23) + '</div><h2 id="' + markerId + '-branch-title"></h2><button type="button" data-branch-cancel class="canvas-dialog-close" aria-label="关闭">' + icon('close') + '</button></div>' +
          '<label>分支条件<textarea name="condition" rows="4" maxlength="500" placeholder="例如，验收失败需要重做"></textarea></label>' +
          '<p class="canvas-branch-help"></p><p class="canvas-branch-error" role="alert" hidden></p>' +
          '<div class="canvas-dialog-actions"><button type="button" data-branch-cancel>取消</button><button type="submit" class="canvas-primary">保存</button></div>' +
        '</form>' +
      '</dialog>' +
    '</section>';

  const editor = host.querySelector('.canvas-editor');
  const viewport = host.querySelector('.canvas-viewport');
  const scene = host.querySelector('.canvas-scene');
  const contextMenu = host.querySelector('.canvas-context-menu');
  const addInputButton = contextMenu.querySelector('[data-action=context-add-input]');
  const addOutputButton = contextMenu.querySelector('[data-action=context-add-output]');
  const contextRemoveButton = contextMenu.querySelector('[data-action=context-remove]');
  const contextAction = name => contextMenu.querySelector('[data-action="context-' + name + '"]');
  const boundary = host.querySelector('.canvas-boundary');
  const anchors = Object.fromEntries([...boundary.querySelectorAll('[data-boundary]')].map(button => [button.dataset.boundary, button]));
  const boundaryLinks = boundary.querySelector('g');
  const boundaryTransferLayer = boundary.querySelector('.canvas-transfer-layer');
  const controllerPlaceholder = host.querySelector('[data-controller-placeholder]');
  let contextTarget = null;
  const nodeLayer = host.querySelector('.canvas-nodes');
  const edgeLayer = host.querySelector('.canvas-edge-layer');
  const transferLayer = host.querySelector('.canvas-transfer-layer');
  const hintText = host.querySelector('.canvas-hint-text');
  const selectionLabel = host.querySelector('.canvas-selection');
  const removeButton = host.querySelector('[data-action=remove]');
  const dialog = host.querySelector('dialog');
  const form = dialog.querySelector('form');
  const branchDialog = host.querySelector('.canvas-branch-dialog');
  const branchForm = branchDialog.querySelector('form');
  const branchError = branchForm.querySelector('.canvas-branch-error');
  const zoomLabel = host.querySelector('.canvas-scale');
  const nodeElements = new Map();
  const edgeElements = new Map();
  const boundaryEdges = new Map();
  const transfers = new Map();
  const seenDeliveries = new Set();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let activityFrame = 0;
  let activityRunId;
  let activityOrigin;
  let activityLocked = false;
  let activityNodes = new Map();
  let project;
  let selectedNode = null;
  let selectedEdge = null;
  let pendingSource = null;
  let pendingPoint = null;
  let dialogNode = null;
  let renameOnly = false;
  let branchRequest = null;
  let pointer = null;
  let autoFit = true;
  let scale = 1;
  let offset = { x: 0, y: 0 };

  function findNode(id) {
    return project?.nodes.find(node => node.id === id);
  }

  function boundSession(node) {
    return node?.type === 'session' ? resolveSession?.(node.sessionId ?? node.id) : null;
  }

  function titleOf(node) {
    const session = boundSession(node);
    return session?.sharedTitle || node.title?.trim() || session?.title || info(node).title;
  }

  function nodeValue(node) {
    return (node.type === 'goal' ? (isGoalWorkflow() ? project.goal : project.workflowPrompt ?? project.goal) : node.text) ?? '';
  }

  function nodePosition(node) {
    if (isGoalWorkflow() && node.id === project.controllerId) {
      return {
        x: (viewport.clientWidth / 2 - offset.x) / scale - nodeWidth / 2,
        y: (controllerTop - offset.y) / scale,
      };
    }
    return { x:point(node.x), y:point(node.y) };
  }

  function setPositions() {
    scene.style.transform = 'translate(' + offset.x + 'px, ' + offset.y + 'px) scale(' + scale + ')';
    viewport.style.setProperty('--canvas-grid-size', (24 * scale) + 'px');
    viewport.style.setProperty('--canvas-grid-x', offset.x + 'px');
    viewport.style.setProperty('--canvas-grid-y', offset.y + 'px');
    zoomLabel.textContent = Math.round(scale * 100) + '%';
    const controller = isGoalWorkflow() && findNode(project.controllerId);
    if (controller) {
      updateNodePosition(controller);
      renderEdges();
    }
    renderBoundary();
  }

  function fitToContents() {
    if (!viewport.clientWidth || !viewport.clientHeight || !project) return;
    const goalMode = isGoalWorkflow();
    const nodes = goalMode ? project.nodes.filter(node => node.id !== project.controllerId) : project.nodes;
    if (!nodes.length) {
      scale = 1;
      offset = { x: 0, y: 0 };
      setPositions();
      return;
    }
    const left = Math.min(...nodes.map(node => point(node.x)));
    const top = Math.min(...nodes.map(node => point(node.y)));
    const width = Math.max(...nodes.map(node => point(node.x) + nodeWidth)) - left;
    const height = Math.max(...nodes.map(node => point(node.y) + heightOf(node))) - top;
    const headroom = goalMode ? Math.min(220, viewport.clientHeight * 0.45) : 0;
    const workingHeight = viewport.clientHeight - headroom;
    scale = Math.min(1, Math.max(minScale, Math.min((viewport.clientWidth - 54) / width, (workingHeight - 54) / height)));
    offset = {
      x: (viewport.clientWidth - width * scale) / 2 - left * scale,
      y: headroom + (workingHeight - height * scale) / 2 - top * scale
    };
    setPositions();
  }

  function zoom(ratio, center = { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 }) {
    autoFit = false;
    const nextScale = Math.max(minScale, Math.min(maxScale, scale * ratio));
    if (nextScale === scale) return;
    offset = {
      x: center.x - (center.x - offset.x) * nextScale / scale,
      y: center.y - (center.y - offset.y) * nextScale / scale
    };
    scale = nextScale;
    setPositions();
  }

  function world(clientX, clientY) {
    const rect = viewport.getBoundingClientRect();
    return {
      x: (clientX - rect.left - offset.x) / scale,
      y: (clientY - rect.top - offset.y) / scale
    };
  }

  function renderStatus() {
    const node = findNode(selectedNode);
    const edge = project?.edges.find(item => item.id === selectedEdge);
    selectionLabel.textContent = node ? titleOf(node) : edge ? titleOf(findNode(edge.from)) + ' → ' + titleOf(findNode(edge.to)) : '';
    removeButton.hidden = !node && !edge;
    const source = findNode(pendingSource?.nodeId);
    const boundarySide = pendingSource?.boundarySide;
    const bindings = workflowConnectionsFor(project);
    hintText.textContent = boundarySide === 'input' ? '把红色端口连到会话输入口'
      : boundarySide === 'output' ? '把绿色端口连到会话输出口'
        : source ? '从 ' + titleOf(source) + ' 连到输入口'
          : project && (!bindings.input || !bindings.output) ? '红色端口接入会话 · 会话输出接到绿色端口'
            : '滚轮缩放 · 右键操作 · 拖动空白处平移';
    editor.classList.toggle('is-connecting', Boolean(pendingSource));
    for (const [id, element] of nodeElements) {
      element.classList.toggle('is-selected', id === selectedNode);
      element.classList.toggle('is-source', id === pendingSource?.nodeId);
      for (const port of element.querySelectorAll('[data-port=out]')) {
        port.classList.toggle('is-active', id === pendingSource?.nodeId && port.dataset.portId === pendingSource.portId);
      }
    }
  }

  function selectNode(id) {
    selectedNode = id;
    selectedEdge = null;
    const node = findNode(id);
    if (node?.type === 'session') onSelect?.(id);
    renderStatus();
    renderEdges();
  }

  function selectEdge(id) {
    pendingSource = null;
    pendingPoint = null;
    selectedNode = null;
    selectedEdge = id;
    renderStatus();
    renderEdges();
    renderBoundary();
  }

  function makePath(className, d) {
    const path = document.createElementNS(svgNamespace, 'path');
    path.setAttribute('class', className);
    path.setAttribute('d', d);
    return path;
  }

  function output(node, port) {
    const position = nodePosition(node);
    return { x: position.x + nodeWidth + 6, y: position.y + portY(node, outputPorts(node), port) };
  }

  function input(node, port) {
    const position = nodePosition(node);
    return { x: position.x - 8, y: position.y + portY(node, inputPorts(node), port) };
  }

  function isGoalWorkflow() {
    return project?.workflowMode === 'goal';
  }

  function currentBoundary(side) {
    return side === 'input' ? (isGoalWorkflow() ? anchors.goal : anchors.prompt)
      : (isGoalWorkflow() ? anchors.result : anchors.output);
  }

  function boundarySideOf(button) {
    return button === anchors.goal || button === anchors.prompt ? 'input' : 'output';
  }

  function toViewport(position) {
    return { x: offset.x + position.x * scale, y: offset.y + position.y * scale };
  }

  function boundaryPoint(button) {
    const rect = viewport.getBoundingClientRect();
    const ring = button.getBoundingClientRect();
    return { x: ring.left + ring.width / 2 - rect.left, y: ring.top + ring.height / 2 - rect.top };
  }

  function boundaryPath(side, boundary, endpoint) {
    const from = side === 'input' ? boundary : endpoint;
    const to = side === 'input' ? endpoint : boundary;
    if (!isGoalWorkflow()) return edgePath(from, to);
    const first = side === 'input' ? {x:from.x, y:from.y + 44} : {x:from.x + 62, y:from.y};
    const second = side === 'input' ? {x:to.x - 62, y:to.y} : {x:to.x, y:to.y + 44};
    return 'M ' + from.x + ' ' + from.y + ' C ' + first.x + ' ' + first.y + ', '
      + second.x + ' ' + second.y + ', ' + to.x + ' ' + to.y;
  }

  function renderBoundary() {
    boundaryEdges.clear();
    boundary.hidden = !project;
    if (!project) {
      controllerPlaceholder.hidden = true;
      controllerPlaceholder.removeAttribute('data-controller-drop');
      boundaryLinks.replaceChildren();
      return;
    }
    const goalMode = isGoalWorkflow();
    anchors.prompt.hidden = goalMode;
    anchors.output.hidden = goalMode;
    anchors.goal.hidden = !goalMode;
    anchors.result.hidden = !goalMode;
    controllerPlaceholder.hidden = !goalMode || Boolean(project.controllerId);
    controllerPlaceholder.toggleAttribute('data-controller-drop', !controllerPlaceholder.hidden);
    const focused = document.activeElement?.dataset.boundaryLink;
    boundaryLinks.replaceChildren();
    const bindings = workflowConnectionsFor(project);
    for (const side of ['input', 'output']) {
      const anchor = currentBoundary(side);
      const binding = bindings[side];
      const node = findNode(binding?.nodeId);
      const active = pendingSource?.boundarySide === side;
      anchor.classList.toggle('is-connected', Boolean(node));
      anchor.classList.toggle('is-pending', active);
      const label = anchor.getAttribute('aria-label');
      anchor.title = side === 'input'
        ? label + ' · 拖到会话输入口，双击编辑'
        : label + ' · 连接会话输出口' + (node ? '，单击查看结果' : '');
      const start = boundaryPoint(anchor);
      if (node) {
        const port = side === 'input' ? input(node, binding.portId) : output(node, binding.portId);
        const path = boundaryPath(side, start, toViewport(port));
        const link = makePath('canvas-boundary-link boundary-link-' + side, path);
        boundaryEdges.set(side, link);
        link.setAttribute('marker-end', 'url(#' + (side === 'output' ? anchorOutputMarkerId : anchorPromptMarkerId) + ')');
        const hit = makePath('canvas-boundary-link-hit', path);
        hit.dataset.boundaryLink = side;
        hit.setAttribute('role', 'button');
        hit.setAttribute('tabindex', '0');
        hit.setAttribute('aria-label', label + '连线 · ' + titleOf(node));
        hit.addEventListener('keydown', event => {
          if (event.key !== 'Delete' && event.key !== 'Backspace') return;
          event.preventDefault();
          event.stopPropagation();
          removeBoundary(side);
        });
        boundaryLinks.append(link, hit);
      }
      if (active && pendingPoint) {
        const path = boundaryPath(side, start, toViewport(pendingPoint));
        boundaryLinks.append(makePath('canvas-boundary-link is-preview boundary-link-' + side, path));
      }
    }
    if (focused) boundaryLinks.querySelector('[data-boundary-link="' + focused + '"]')?.focus({preventScroll:true});
  }

  function controlSocket(node, direction, controller) {
    const position = nodePosition(node);
    return {
      x: position.x + nodeWidth * (direction === 'control-in' ? 0.70 : 0.30),
      y: position.y + (controller ? heightOf(node) + 7 : -7),
    };
  }

  function pathForEdge(edge, from, to, startPoint) {
    if (isControl(edge)) {
      const inbound = edge.kind === 'control-in';
      return controlPath(controlSocket(from, edge.kind, !inbound), controlSocket(to, edge.kind, inbound), inbound ? -1 : 1);
    }
    const start = startPoint || output(from, edge.fromPort);
    const end = input(to, edge.toPort);
    if (!edge.condition && !edge.branchOf) return edgePath(start, end);
    if (isGoalWorkflow() && to.id === project.controllerId && start.y > end.y + 25) {
      const bendX = Math.min(start.x, end.x) - 42;
      const bendY = end.y + Math.min(70, (start.y - end.y) * 0.4);
      return 'M ' + start.x + ' ' + start.y + ' C ' + start.x + ' ' + (start.y - 48) + ', '
        + bendX + ' ' + (bendY + 24) + ', ' + bendX + ' ' + bendY + ' C '
        + bendX + ' ' + (end.y + 16) + ', ' + bendX + ' ' + end.y + ', ' + end.x + ' ' + end.y;
    }
    return branchPath(start, end, edge.from === edge.to);
  }

  function branchPoint(baseEdge, portId) {
    const ports = baseEdge?.branchPorts || [];
    const index = ports.indexOf(portId);
    const from = findNode(baseEdge?.from), to = findNode(baseEdge?.to);
    if (index < 0 || !from || !to) return null;
    const geometry = makePath('', pathForEdge(baseEdge, from, to));
    return geometry.getPointAtLength(geometry.getTotalLength() * (index + 1) / (ports.length + 1));
  }

  function branchPortElement(base, portId) {
    const position = branchPoint(base, portId);
    if (!position) return;
    const connected = project.edges.find(edge => edge.branchPortId === portId);
    const control = document.createElementNS(svgNamespace, 'g');
    control.setAttribute('class', 'canvas-branch-port' + (connected ? ' is-connected' : '')
      + (pendingSource?.branchPortId === portId ? ' is-pending' : ''));
    control.setAttribute('transform', 'translate(' + position.x + ' ' + position.y + ')');
    control.setAttribute('role', 'button');
    control.setAttribute('tabindex', '0');
    control.setAttribute('aria-label', connected ? '已连接的分支口' : '连接分支口');
    control.dataset.branchPort = portId;
    control.dataset.branchBase = base.id;
    const hit = document.createElementNS(svgNamespace, 'circle');
    hit.setAttribute('r', '12');
    hit.setAttribute('class', 'canvas-branch-port-hit');
    const ring = document.createElementNS(svgNamespace, 'circle');
    ring.setAttribute('r', '5.5');
    ring.setAttribute('class', 'canvas-branch-port-ring');
    control.append(hit, ring);
    control.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      chooseBranch(base.id, portId);
    });
    return control;
  }

  function updateSessionNumber(element, id) {
    const number = element.querySelector('.canvas-node-number');
    if (!number) return;
    const node = findNode(id);
    const sequence = resolveSessionNumber?.(node?.sessionId ?? id);
    number.hidden = !sequence;
    number.textContent = typeof sequence === 'number' ? 'N.' + sequence : sequence || '';
  }

  function applyActivity() {
    for (const [id, element] of nodeElements) {
      if (element.dataset.nodeType === 'session') updateSessionNumber(element, id);
      const state = activityNodes.get(id);
      element.classList.toggle('is-origin', !isGoalWorkflow() && id === activityOrigin);
      element.classList.toggle('is-working', state === 'received' || state === 'processing');
      element.classList.toggle('is-awaiting', state === 'dispatched');
    }
  }

  function transferRoute(task) {
    const { from, to, viaNodeId, edgeIds } = task;
    if (!from || !to || task.kind === 'compose') return [];
    if (from.id === 'canvas' && ['brief','guidance'].includes(task.kind)
        && workflowConnectionsFor(project).input?.nodeId === to.id) return [{ boundary:'input' }];
    if (Array.isArray(edgeIds) && edgeIds.length) {
      function walk(route) {
        let current = from.id;
        const segments = [];
        for (const id of route) {
          const edge = project.edges.find(item => item.id === id);
          if (!edge || (edge.from !== current && edge.to !== current)) return [];
          const reverse = edge.from !== current;
          current = reverse ? edge.from : edge.to;
          segments.push({ id, reverse });
        }
        return current === to.id ? segments : [];
      }
      const forward = walk(edgeIds);
      return forward.length ? forward : walk([...edgeIds].reverse());
    }
    const direct = project.edges.find(edge => edge.id === task.edgeId);
    if (direct && direct.from === from.id && direct.to === to.id) return [{ id:direct.id, reverse:false }];
    if (direct && direct.to === from.id && direct.from === to.id) return [{ id:direct.id, reverse:true }];
    const reverse = task.kind === 'question' || task.kind === 'return';
    const waypoints = viaNodeId && viaNodeId !== from.id && viaNodeId !== to.id
      ? [from.id, viaNodeId, to.id] : [from.id, to.id];
    const segments = [];
    for (let index = 1; index < waypoints.length; index += 1) {
      const start = waypoints[index - 1];
      const end = waypoints[index];
      const paths = project.edges.filter(item => reverse ? item.from === end && item.to === start : item.from === start && item.to === end);
      const edge = paths.find(item => item.id === task.edgeId) || (paths.length === 1 ? paths[0] : null);
      if (!edge) return [];
      segments.push({ id: edge.id, reverse });
    }
    return segments;
  }

  function paintTransfers(timestamp) {
    activityFrame = 0;
    const highlighted = new Set();
    for (const [id, transfer] of transfers) {
      const elapsed = Math.max(0, timestamp - transfer.started);
      const duration = transferLegMs * transfer.segments.length;
      if (elapsed >= duration) {
        transfers.delete(id);
        transfer.group.remove();
        continue;
      }
      const section = Math.floor(elapsed / transferLegMs);
      const route = transfer.segments[section];
      const edge = route.boundary ? boundaryEdges.get(route.boundary) : edgeElements.get(route.id);
      if (!edge) {
        transfer.dot.setAttribute('visibility', 'hidden');
        transfer.tail.setAttribute('visibility', 'hidden');
        continue;
      }
      highlighted.add(edge);
      if (reducedMotion.matches) {
        transfer.dot.setAttribute('visibility', 'hidden');
        transfer.tail.setAttribute('visibility', 'hidden');
        continue;
      }
      const progress = elapsed / transferLegMs - section;
      const length = edge.getTotalLength();
      const space = route.boundary ? 14 : 14 / scale;
      for (const [circle, position] of [[transfer.dot, progress], [transfer.tail, Math.max(0, progress - space / Math.max(1, length))]]) {
        const point = edge.getPointAtLength(length * (route.reverse ? 1 - position : position));
        circle.setAttribute('cx', point.x);
        circle.setAttribute('cy', point.y);
        circle.removeAttribute('visibility');
      }
    }
    for (const edge of [...edgeElements.values(), ...boundaryEdges.values()]) {
      edge.classList.toggle('is-transferring', highlighted.has(edge));
    }
    if (transfers.size) activityFrame = requestAnimationFrame(paintTransfers);
  }

  function clearTransfers() {
    cancelAnimationFrame(activityFrame);
    activityFrame = 0;
    transfers.clear();
    transferLayer.replaceChildren();
    boundaryTransferLayer.replaceChildren();
    for (const edge of [...edgeElements.values(), ...boundaryEdges.values()]) edge.classList.remove('is-transferring');
  }

  function setActivity(run, originId) {
    activityOrigin = originId;
    const tracking = activityRunId === run?.id;
    if (!tracking) {
      activityRunId = run?.id;
      seenDeliveries.clear();
      clearTransfers();
    }
    const active = run && ['running', 'paused'].includes(run.status);
    activityLocked = Boolean(active);
    const liveIds = new Set(run?.activeTaskIds ?? [run?.activeTaskId]);
    const liveTasks = active ? run.tasks.filter(task => liveIds.has(task.id)) : [];
    activityNodes = new Map(liveTasks.map(task => [task.to.id, task.status]));
    applyActivity();
    renderBoundary();
    if (!project || !run) return;
    const tasks = new Map(run.tasks.map(task => [task.id, task]));
    const now = Date.now();
    for (const event of run.events) {
      if (event.type !== 'receive' || seenDeliveries.has(event.id)) continue;
      seenDeliveries.add(event.id);
      const age = now - Date.parse(event.time);
      if ((!tracking && !active) || !Number.isFinite(age) || age < -1000 || age > transferRecencyMs) continue;
      const task = tasks.get(event.taskId);
      const segments = task ? transferRoute(task) : [];
      if (!segments.length) continue;
      const group = document.createElementNS(svgNamespace, 'g');
      const dot = document.createElementNS(svgNamespace, 'circle');
      const tail = document.createElementNS(svgNamespace, 'circle');
      for (const [circle, style, radius] of [[tail, 'tail', '4'], [dot, 'dot', '5.5']]) {
        circle.setAttribute('class', 'canvas-transfer-' + style);
        circle.setAttribute('r', radius);
        circle.setAttribute('visibility', 'hidden');
        group.append(circle);
      }
      (segments[0].boundary ? boundaryTransferLayer : transferLayer).append(group);
      transfers.set(event.id, { segments, group, dot, tail, started:performance.now() });
    }
    if (transfers.size && !activityFrame) activityFrame = requestAnimationFrame(paintTransfers);
  }

  function renderEdges() {
    edgeLayer.replaceChildren();
    edgeElements.clear();
    if (!project) return;
    for (const edge of project.edges) {
      if (isControl(edge) && !isGoalWorkflow()) continue;
      const from = findNode(edge.from);
      const to = findNode(edge.to);
      if (!from || !to) continue;
      const base = edge.branchOf && project.edges.find(item => item.id === edge.branchOf);
      const d = pathForEdge(edge, from, to, branchPoint(base, edge.branchPortId));
      const selected = edge.id === selectedEdge;
      const branched = edge.condition || edge.branchOf;
      const style = branched ? ' branch' + (edge.condition ? ' is-conditional' : ' is-branch-missing')
        : isControl(edge) ? ' ' + edge.kind : '';
      const line = makePath('canvas-edge' + style + (selected ? ' is-selected' : ''), d);
      const arrow = branched ? branchMarkerId : edge.kind === 'control-in' ? controlInMarkerId
        : edge.kind === 'control-out' ? controlOutMarkerId : selected ? selectedMarkerId : markerId;
      line.setAttribute('marker-end', 'url(#' + arrow + ')');
      const hitArea = makePath('canvas-edge-hit', d);
      hitArea.dataset.edgeId = edge.id;
      hitArea.setAttribute('tabindex', '0');
      hitArea.setAttribute('role', 'button');
      const kind = edge.kind === 'control-in' ? '总控输入' : edge.kind === 'control-out' ? '总控输出' : branched ? '分支' : '连线';
      hitArea.setAttribute('aria-label', '选择' + kind + ' ' + titleOf(from) + ' 到 ' + titleOf(to)
        + (edge.condition ? '，条件：' + edge.condition : edge.branchOf ? '，条件待设置' : ''));
      if (edge.condition) {
        const tooltip = document.createElementNS(svgNamespace, 'title');
        tooltip.textContent = '如果 ' + edge.condition;
        hitArea.append(tooltip);
      }
      hitArea.addEventListener('click', () => selectEdge(edge.id));
      hitArea.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectEdge(edge.id);
          edgeLayer.querySelector('.canvas-edge.is-selected + .canvas-edge-hit')?.focus();
        }
      });
      edgeLayer.append(line, hitArea);
      edgeElements.set(edge.id, line);
      if (edge.condition) {
        const label = document.createElementNS(svgNamespace, 'text');
        const location = line.getPointAtLength(line.getTotalLength() / 2);
        const words = [...graphemes.segment(edge.condition.replace(/\s+/g, ' '))];
        label.setAttribute('x', location.x);
        label.setAttribute('y', location.y - 9);
        label.setAttribute('class', 'canvas-branch-label');
        label.setAttribute('aria-hidden', 'true');
        label.textContent = '如果 ' + words.slice(0, 18).map(item => item.segment).join('') + (words.length > 18 ? '…' : '');
        edgeLayer.append(label);
      }
    }
    for (const edge of project.edges) {
      for (const id of edge.branchPorts || []) {
        const port = branchPortElement(edge, id);
        if (port) edgeLayer.append(port);
      }
    }
    const from = findNode(pendingSource?.nodeId);
    if (from && pendingPoint) {
      const base = project.edges.find(edge => edge.id === pendingSource.branchOf);
      const start = branchPoint(base, pendingSource.branchPortId) || output(from, pendingSource.portId);
      const path = makePath('canvas-edge is-preview', edgePath(start, pendingPoint));
      path.setAttribute('marker-end', 'url(#' + selectedMarkerId + ')');
      edgeLayer.append(path);
    }
  }

  function updateNodePosition(node) {
    const element = nodeElements.get(node.id);
    if (!element) return;
    const position = nodePosition(node);
    element.style.left = position.x + 'px';
    element.style.top = position.y + 'px';
  }

  function renderNodes() {
    nodeLayer.replaceChildren();
    nodeElements.clear();
    for (const node of project.nodes) {
      const kind = info(node);
      const element = document.createElement('article');
      element.className = 'canvas-node canvas-node-' + kind.color;
      element.dataset.nodeId = node.id;
      element.dataset.nodeType = node.type;
      const controller = isGoalWorkflow() && node.id === project.controllerId;
      element.classList.toggle('is-controller', controller);
      if (controller) element.setAttribute('data-controller-drop', '');
      element.style.height = heightOf(node) + 'px';
      element.tabIndex = 0;
      element.setAttribute('aria-label', kind.label + ' ' + titleOf(node));
      element.innerHTML =
        '<div class="canvas-node-top">' +
          '<div class="canvas-node-icon"></div>' +
          '<div class="canvas-node-heading"><small class="canvas-node-number" hidden></small><strong class="canvas-node-title"></strong></div>' +
          (node.type !== 'goal' ? '<span class="canvas-node-badge"></span>' : '') +
        '</div>' +
        '<p class="canvas-node-text"></p>' +
        '<button class="canvas-node-edit" type="button">' + icon('pencil', 13) + '<span></span></button>';
      const title = titleOf(node);
      const previewIcon = element.querySelector('.canvas-node-icon');
      if (node.type === 'session') {
        previewIcon.textContent = firstGlyph(title);
        previewIcon.classList.add('canvas-session-glyph');
        updateSessionNumber(element, node.id);
      } else previewIcon.innerHTML = icon(kind.icon, 23);
      if (controller) {
        const role = document.createElement('span');
        role.className = 'canvas-controller-role';
        role.textContent = '总控';
        element.append(role);
      }
      const value = nodeValue(node);
      element.querySelector('.canvas-node-title').textContent = title;
      element.querySelector('.canvas-node-title').title = title;
      const badge = element.querySelector('.canvas-node-badge');
      if (node.type === 'session') badge.textContent = '待连接';
      if (node.type === 'prompt') {
        const hasSource = project.edges.some(edge => !isControl(edge) && edge.to === node.id);
        badge.textContent = inputPorts(node).length ? (hasSource ? '生成' : '待接入') : '原文';
      }
      const content = element.querySelector('.canvas-node-text');
      content.textContent = value || (node.type === 'session' ? '填写本会话负责的工作' : '点击编辑填写内容');
      if (value) content.title = value;
      if (!value) content.classList.add('is-empty');
      const edit = element.querySelector('.canvas-node-edit');
      edit.querySelector('span').textContent = node.type === 'goal' ? '设置项目目标' : node.type === 'session' ? '编辑分工' : '编辑';
      edit.setAttribute('aria-label', node.type === 'goal' ? '设置项目目标' : (node.type === 'session' ? '编辑分工 ' : '编辑 ') + title);
      edit.addEventListener('click', () => openEditor(node.id));
      for (const [direction, ports] of [['in', inputPorts(node)], ['out', outputPorts(node)]]) {
        for (const [index, id] of ports.entries()) {
          const port = document.createElement('button');
          port.type = 'button';
          port.className = 'canvas-port canvas-port-' + direction;
          port.dataset.port = direction;
          port.dataset.portId = id;
          port.style.top = (portY(node, ports, id) - 1) + 'px';
          const binding = workflowConnectionsFor(project)[direction === 'in' ? 'input' : 'output'];
          const boundaryLinked = binding?.nodeId === node.id && binding.portId === id;
          const occupied = boundaryLinked || (direction === 'in' && (reservedWorkflowInput(node.id, id) || normalInputEdge(node.id, id)));
          port.classList.toggle('is-occupied', occupied);
          const label = (direction === 'in' ? '输入口' : '输出口') + (ports.length > 1 ? ' ' + (index + 1) : '');
          port.title = occupied ? label + '（已连接）' : label;
          port.setAttribute('aria-label', title + ' ' + port.title);
          port.addEventListener('click', event => {
            if (event.detail !== 0) return;
            if (direction === 'out') chooseOutput(node.id, id);
            else connect(node.id, id);
          });
          element.append(port);
        }
      }

      if (isGoalWorkflow()) {
        const origin = nodePosition(node);
        for (const direction of ['control-in', 'control-out']) {
          const wired = project.edges.some(edge => edge.kind === direction && (edge.from === node.id || edge.to === node.id));
          if (!controller && !wired) continue;
          const position = controlSocket(node, direction, controller);
          const pin = document.createElement('span');
          pin.className = 'canvas-control-pin ' + direction;
          pin.style.left = (position.x - origin.x) + 'px';
          pin.style.top = (position.y - origin.y) + 'px';
          pin.title = direction === 'control-in' ? '总控输入' : '总控输出';
          pin.setAttribute('aria-hidden', 'true');
          element.append(pin);
        }
      }

      element.addEventListener('keydown', event => {
        if (event.target !== element) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          openEditor(node.id);
        } else if (event.key === ' ') {
          event.preventDefault();
          selectNode(node.id);
        }
      });
      element.addEventListener('dblclick', event => {
        if (!event.target.closest('button')) openEditor(node.id);
      });
      nodeElements.set(node.id, element);
      nodeLayer.append(element);
      updateNodePosition(node);
    }
  }

  function redraw() {
    closeContextMenu();
    host.querySelector('.canvas-empty').hidden = Boolean(project.nodes.length);
    const visibleEdges = project.edges.filter(edge => isGoalWorkflow() || !isControl(edge));
    const connectionCount = visibleEdges.length + Object.keys(workflowConnectionsFor(project)).length;
    host.querySelector('.canvas-count').textContent = project.nodes.length + ' 个节点 · ' + connectionCount + ' 条连线';
    renderNodes();
    applyActivity();
    renderStatus();
    renderEdges();
    renderBoundary();
  }

  function change() {
    redraw();
    onChange?.(structuredClone(project));
  }

  function openEditor(id, rename = false) {
    const node = findNode(id);
    if (!node) return;
    if (node.type === 'goal') {
      onEditGoal?.();
      return;
    }
    if (dialog.open) dialog.close();
    selectNode(id);
    dialogNode = id;
    renameOnly = rename && node.type === 'session';
    const kind = info(node);
    const dialogIcon = dialog.querySelector('.canvas-dialog-icon');
    if (node.type === 'session') dialogIcon.textContent = firstGlyph(titleOf(node));
    else dialogIcon.innerHTML = icon(kind.icon, 23);
    dialog.querySelector('h2').textContent = renameOnly ? '重命名会话节点'
      : node.type === 'session' ? '编辑 ' + titleOf(node) + ' 分工' : '编辑' + kind.label;
    form.querySelector('.canvas-field-title').hidden = node.type === 'session' && !renameOnly;
    form.querySelector('.canvas-field-text').hidden = renameOnly;
    form.elements.title.value = titleOf(node);
    form.elements.text.value = nodeValue(node);
    form.querySelector('.canvas-field-label').textContent = kind.field;
    form.elements.text.placeholder = node.type === 'session' ? '例如，拆解任务并汇总结果' : '';
    dialog.showModal();
    form.elements[renameOnly ? 'title' : 'text'].focus();
  }

  function addNode(data, position, edit = false, controller = false) {
    if (!project) return null;
    if (!['prompt', 'session'].includes(data?.type)) return null;
    if (data.type === 'session') {
      data = resolveSession?.(data.sessionId ?? data.id);
      if (!data) {
        showMessage('请先从目标对话接入协作画布。');
        return null;
      }
    }
    const newNode = {
      id: data.type === 'session' && !findNode(data.id) ? data.id : crypto.randomUUID(),
      type: data.type,
      x: Math.round(position.x),
      y: Math.round(position.y),
      title: typeof data.title === 'string' ? data.title.slice(0, 120) : info(data).title,
      text: typeof data.text === 'string' ? data.text.slice(0, 6000) : '',
      inputs: data.type === 'session' ? ['in'] : [],
      outputs: ['out']
    };
    if (newNode.type === 'session') {
      newNode.provider = data.provider;
      newNode.sessionId = data.sessionId ?? data.id;
    }
    project.nodes.push(newNode);
    if (controller) assignController(newNode.id);
    selectNode(newNode.id);
    change();
    if (edit) openEditor(newNode.id);
    return newNode.id;
  }

  function showMessage(message) {
    if (notify) notify(message);
    else hintText.textContent = message;
  }

  function chooseOutput(nodeId, portId) {
    if (pendingSource?.boundarySide === 'output') {
      connectBoundary('output', nodeId, portId);
      return false;
    }
    selectNode(nodeId);
    pendingSource = { nodeId, portId };
    pendingPoint = null;
    renderStatus();
    renderEdges();
    renderBoundary();
    return true;
  }

  function chooseBoundary(side) {
    selectedNode = null;
    selectedEdge = null;
    pendingSource = {boundarySide: side};
    pendingPoint = null;
    renderStatus();
    renderEdges();
    renderBoundary();
  }

  function boundarySourceReady() {
    return Boolean(pendingSource?.nodeId && !pendingSource.branchOf);
  }

  function normalInputEdge(nodeId, portId) {
    return project.edges.find(edge => !isControl(edge) && edge.to === nodeId && edge.toPort === portId);
  }

  function reservedWorkflowInput(nodeId, portId) {
    return Object.values(project.workflowConnections || {}).some(bindings =>
      bindings.input?.nodeId === nodeId && bindings.input.portId === portId);
  }

  function connectBoundary(side, nodeId, portId) {
    const node = findNode(nodeId);
    const allowed = node && (side === 'input' ? inputPorts(node) : outputPorts(node)).includes(portId);
    clearConnection();
    if (!allowed || node.type !== 'session') return showMessage('工作流端口须连接会话节点。');
    if (isGoalWorkflow() && nodeId !== project.controllerId) return showMessage('目标模式的工作流端口须连接总控会话。');
    if (side === 'input' && normalInputEdge(nodeId, portId)) {
      return showMessage('此输入口已连接，请另选空闲输入口。');
    }
    const connections = workflowConnectionsFor(project);
    if (connections[side]?.nodeId !== nodeId || connections[side]?.portId !== portId) {
      const mode = isGoalWorkflow() ? 'goal' : 'single';
      project.workflowConnections = {
        ...project.workflowConnections,
        [mode]: {...connections, [side]:{nodeId,portId}},
      };
      change();
    }
    currentBoundary(side).focus({preventScroll:true});
  }

  function removeBoundary(side) {
    const mode = isGoalWorkflow() ? 'goal' : 'single';
    const connections = {...workflowConnectionsFor(project)};
    delete connections[side];
    project.workflowConnections = {...project.workflowConnections, [mode]:connections};
    clearConnection();
    change();
    currentBoundary(side).focus({preventScroll:true});
  }

  function chooseBranch(edgeId, portId) {
    const base = project.edges.find(edge => edge.id === edgeId && edge.branchPorts?.includes(portId));
    if (!base) return false;
    const connected = project.edges.find(edge => edge.branchOf === edgeId && edge.branchPortId === portId);
    if (connected) {
      selectEdge(connected.id);
      return false;
    }
    selectEdge(edgeId);
    pendingSource = {nodeId:base.from, portId:base.fromPort, branchOf:edgeId, branchPortId:portId};
    renderStatus();
    renderEdges();
    renderBoundary();
    edgeLayer.querySelector('[data-branch-port="' + CSS.escape(portId) + '"]')?.focus({preventScroll:true});
    return true;
  }

  function clearConnection() {
    pendingSource = null;
    pendingPoint = null;
    renderStatus();
    renderEdges();
    renderBoundary();
  }

  function connect(to, toPort) {
    if (!pendingSource) {
      showMessage('先选择一个输出口，再连接输入口。');
      return;
    }
    if (pendingSource.boundarySide === 'input') return connectBoundary('input', to, toPort);
    if (pendingSource.boundarySide === 'output') {
      return showMessage('绿色工作流端口需连接会话的输出口。');
    }
    const { nodeId: from, portId: fromPort, branchOf, branchPortId } = pendingSource;
    clearConnection();
    if (from === to && !branchOf) {
      showMessage('请选择另一个节点作为下游。');
      return;
    }
    const target = findNode(to);
    if (!target || !inputPorts(target).includes(toPort)) return;
    if (branchOf && target.type === 'prompt' && findNode(from)?.type !== 'session') {
      return showMessage('提示词的输入口需要连接上游会话。');
    }
    if (reservedWorkflowInput(to, toPort)) {
      return showMessage('此输入口已连接工作流输入，请另选空闲输入口。');
    }
    const occupied = normalInputEdge(to, toPort);
    if (occupied) {
      if (occupied.from === from && occupied.fromPort === fromPort && occupied.branchPortId === branchPortId) selectEdge(occupied.id);
      else showMessage('此输入口已连接，请先删除原连线。');
      return;
    }
    if (project.edges.some(edge => !isControl(edge) && edge.from === from && edge.to === to)) {
      showMessage('两个节点之间已存在连线。');
      return;
    }
    if (!branchOf && makesCycle(project.edges, from, to)) {
      showMessage('普通连线不能回环。请通过右键连线增加条件分支。');
      return;
    }
    if (project.edges.length >= maxEdges) return showMessage('画布连线数量已达上限。');
    const edge = { id: crypto.randomUUID(), from, to, fromPort, toPort };
    if (branchOf) Object.assign(edge, {branchOf, branchPortId});
    project.edges.push(edge);
    selectEdge(edge.id);
    change();
  }

  function remove(id = selectedNode, edgeId = selectedEdge) {
    if (!project || (!id && !edgeId)) return;
    if (id) {
      project.nodes = project.nodes.filter(node => node.id !== id);
      if (project.controllerId === id) project.controllerId = '';
      for (const bindings of Object.values(project.workflowConnections || {})) {
        for (const side of ['input','output']) {
          if (bindings[side]?.nodeId === id) delete bindings[side];
        }
      }
      if (pendingSource?.nodeId === id) {
        pendingSource = null;
        pendingPoint = null;
      }
    }
    const removed = new Set(project.edges.filter(edge => edge.id === edgeId || (id && (edge.from === id || edge.to === id))).map(edge => edge.id));
    project.edges = project.edges.filter(edge => !removed.has(edge.id) && !removed.has(edge.branchOf));
    if (removed.has(pendingSource?.branchOf)) {
      pendingSource = null;
      pendingPoint = null;
    }
    selectedNode = null;
    selectedEdge = null;
    change();
  }

  function assignController(id) {
    const last = project.controllerId;
    project.controllerId = id;
    if (project.workflowConnections?.goal && id !== last) project.workflowConnections.goal = {};
    project.edges = project.edges.flatMap(edge => {
      if (!isControl(edge)) return [edge];
      const changed = edge.kind === 'control-in' && edge.to === last ? {...edge, to:id}
        : edge.kind === 'control-out' && edge.from === last ? {...edge, from:id} : edge;
      return changed.from === changed.to ? [] : [changed];
    });
  }

  function bindController(data) {
    if (!isGoalWorkflow() || activityLocked || data?.type !== 'session') return;
    const session = resolveSession?.(data.sessionId ?? data.id);
    if (!session) return showMessage('请把左侧已接入的会话拖到总控。');
    const canonical = session.sessionId ?? session.id;
    const existing = findNode(project.controllerId)?.sessionId === canonical ? findNode(project.controllerId)
      : project.nodes.find(node => node.type === 'session' && (node.sessionId ?? node.id) === canonical);
    if (existing) {
      if (existing.id === project.controllerId) return focusNode(existing.id);
      assignController(existing.id);
      selectNode(existing.id);
      change();
    } else addNode(session, localPlacement(), false, true);
    if (autoFit) fitToContents();
  }

  function connectController(id, kind) {
    if (!isGoalWorkflow() || !findNode(id)) return;
    const controller = findNode(project.controllerId);
    if (!controller || controller.id === id) return;
    const from = kind === 'control-in' ? id : controller.id;
    const to = kind === 'control-in' ? controller.id : id;
    const existing = project.edges.find(edge => edge.kind === kind && edge.from === from && edge.to === to);
    if (existing) return selectEdge(existing.id);
    if (project.edges.length >= maxEdges) return showMessage('画布连线数量已达上限。');
    const edge = {id:crypto.randomUUID(),kind,from,to};
    project.edges.push(edge);
    selectEdge(edge.id);
    change();
  }

  function canBranch(edge) {
    if (!edge || isControl(edge) || edge.branchOf) return false;
    const source = findNode(edge.from);
    return source?.type === 'session' || (source?.type === 'prompt' && inputPorts(source).length > 0);
  }

  function addBranchPort(edgeId) {
    const edge = project.edges.find(item => item.id === edgeId);
    if (!canBranch(edge) || (edge.branchPorts?.length || 0) >= maxBranchPorts) return;
    const id = crypto.randomUUID();
    edge.branchPorts = [...(edge.branchPorts || []), id];
    change();
    edgeLayer.querySelector('[data-branch-port="' + CSS.escape(id) + '"]')?.focus({preventScroll:true});
  }

  function removeBranchPort(edgeId, portId) {
    const base = project.edges.find(item => item.id === edgeId && item.branchPorts?.includes(portId));
    if (!base) return;
    base.branchPorts = base.branchPorts.filter(id => id !== portId);
    if (!base.branchPorts.length) delete base.branchPorts;
    project.edges = project.edges.filter(edge => edge.branchPortId !== portId);
    if (pendingSource?.branchPortId === portId) {
      pendingSource = null;
      pendingPoint = null;
    }
    selectEdge(edgeId);
    change();
  }

  function showBranchError(message) {
    branchError.textContent = message;
    branchError.hidden = !message;
  }

  function openBranchEditor(edgeId) {
    const edge = project.edges.find(item => item.id === edgeId);
    if (!edge?.branchOf && !edge?.condition && !canBranch(edge)) return;
    if (branchDialog.open) branchDialog.close();
    branchRequest = edgeId;
    const condition = branchForm.elements.condition;
    branchForm.querySelector('h2').textContent = edge.condition ? '编辑分支条件' : '设置分支条件';
    condition.value = edge.condition || '';
    branchForm.querySelector('.canvas-branch-help').textContent = edge.branchOf
      ? (isGoalWorkflow() ? '总控' : '上一个会话') + '会根据条件选择分支。未匹配时沿原连线继续。'
      : '普通连线不能回环。';
    showBranchError('');
    branchDialog.showModal();
    condition.focus();
  }

  function saveBranch(event) {
    event.preventDefault();
    if (!branchRequest) return;
    const edgeId = branchRequest;
    const edge = project.edges.find(item => item.id === edgeId);
    if (!edge) return showBranchError('此连线已变更，请重新选择。');
    const condition = branchForm.elements.condition.value.trim();
    if (condition.length > conditionLimit) return showBranchError('分支条件不能超过 500 个字。');
    if (condition) {
      edge.condition = condition;
    } else {
      if (!edge.branchOf && makesCycle(project.edges.filter(link => link.id !== edgeId), edge.from, edge.to)) {
        return showBranchError('这条分支会回环，请保留分支条件。');
      }
      delete edge.condition;
    }
    branchDialog.close();
    branchRequest = null;
    selectEdge(edgeId);
    change();
    edgeLayer.querySelector('[data-edge-id="' + CSS.escape(edgeId) + '"]')?.focus({preventScroll:true});
  }

  function addPort(nodeId, direction) {
    const node = findNode(nodeId);
    if (!node || (direction === 'in' && node.type === 'goal')) return;
    const ports = direction === 'in' ? inputPorts(node) : outputPorts(node);
    if (ports.length >= maxPorts) {
      showMessage('此节点的端口数量已达上限。');
      return;
    }
    const next = [...ports, crypto.randomUUID()];
    if (direction === 'in') node.inputs = next;
    else node.outputs = next;
    change();
  }

  function closeContextMenu(restoreFocus = false) {
    if (contextMenu.hidden) return;
    const target = contextTarget;
    contextMenu.hidden = true;
    contextTarget = null;
    if (restoreFocus) {
      const element = target.boundarySide ? currentBoundary(target.boundarySide)
        : target.nodeId ? nodeElements.get(target.nodeId)
          : edgeLayer.querySelector('[data-edge-id="' + CSS.escape(target.edgeId) + '"]');
      (element || viewport).focus({ preventScroll: true });
    }
  }

  function openContextMenu(event) {
    event.preventDefault();
    const node = findNode(event.target.closest('[data-node-id]')?.dataset.nodeId);
    const port = event.target.closest('[data-branch-port]');
    const boundaryButton = event.target.closest('[data-boundary]');
    const clickedBoundary = event.target.closest('[data-boundary-link]')?.dataset.boundaryLink
      ?? (boundaryButton ? boundarySideOf(boundaryButton) : null);
    const boundarySide = clickedBoundary && workflowConnectionsFor(project)[clickedBoundary] ? clickedBoundary : null;
    const edgeId = port?.dataset.branchBase ?? event.target.closest('[data-edge-id]')?.dataset.edgeId;
    if ((!node && !edgeId && !boundarySide) || pointer) {
      closeContextMenu();
      return;
    }
    contextTarget = node ? { nodeId: node.id } : { edgeId, branchPortId:port?.dataset.branchPort, boundarySide };
    addInputButton.hidden = !node || node.type === 'goal';
    addOutputButton.hidden = !node;
    addInputButton.disabled = !!node && inputPorts(node).length >= maxPorts;
    addOutputButton.disabled = !!node && outputPorts(node).length >= maxPorts;
    contextAction('rename').hidden = node?.type !== 'session';
    contextAction('duplicate-session').hidden = !boundSession(node);
    for (const kind of ['control-in', 'control-out']) {
      const action = contextAction(kind);
      action.hidden = !isGoalWorkflow() || !node;
      action.disabled = !findNode(project.controllerId) || node?.id === project.controllerId;
      action.title = !findNode(project.controllerId) ? '请先设置总控会话' : '';
    }
    const edge = project.edges.find(item => item.id === edgeId);
    contextAction('branch-add').hidden = Boolean(port) || !canBranch(edge);
    contextAction('branch-add').disabled = (edge?.branchPorts?.length || 0) >= maxBranchPorts;
    const branchEdit = contextAction('branch-edit');
    branchEdit.hidden = Boolean(port) || !(edge?.branchOf || edge?.condition || canBranch(edge));
    branchEdit.querySelector('span').textContent = edge?.condition ? '编辑分支条件' : '设置分支条件';
    contextAction('branch-remove').hidden = !port;
    contextRemoveButton.hidden = Boolean(port);
    contextRemoveButton.querySelector('span').textContent = node?.type === 'session' ? '删除该会话节点' : node ? '删除节点' : '删除连线';
    const rect = viewport.getBoundingClientRect();
    const target = event.target.getBoundingClientRect();
    const mousePosition = event.clientX || event.clientY;
    contextMenu.hidden = false;
    const x = (mousePosition ? event.clientX : target.left + target.width / 2) - rect.left;
    const y = (mousePosition ? event.clientY : target.top + target.height / 2) - rect.top;
    contextMenu.style.left = Math.max(4, Math.min(x, rect.width - contextMenu.offsetWidth - 4)) + 'px';
    contextMenu.style.top = Math.max(4, Math.min(y, rect.height - contextMenu.offsetHeight - 4)) + 'px';
    contextMenu.querySelector('button:not([hidden]):not([disabled])').focus({ preventScroll: true });
  }

  function dismissContextMenu(event) {
    if (!contextMenu.contains(event.target)) closeContextMenu();
  }

  function localPlacement() {
    const rect = viewport.getBoundingClientRect();
    const mid = world(rect.left + rect.width / 2, rect.top + (rect.height - 35) / 2);
    const centered = { x: mid.x - nodeWidth / 2, y: mid.y - nodeHeight / 2 };
    const candidates = [
      centered,
      { x: centered.x, y: centered.y + nodeHeight + 28 },
      { x: centered.x + nodeWidth + 32, y: centered.y },
      { x: centered.x - nodeWidth - 32, y: centered.y },
      { x: centered.x, y: centered.y - nodeHeight - 28 }
    ];
    return candidates.find(proposed => project.nodes.every(node => Math.abs(point(node.x) - proposed.x) > nodeWidth + 10 || Math.abs(point(node.y) - proposed.y) > nodeHeight + 10)) ?? { x: centered.x + 30, y: centered.y + 30 };
  }

  host.querySelector('.canvas-tools').addEventListener('click', event => {
    if (!project) return;
    const button = event.target.closest('[data-add]');
    if (!button) return;
    if (button.dataset.add === 'goal') onEditGoal?.();
    if (button.dataset.add === 'prompt') addNode({ type: 'prompt' }, localPlacement(), true);
  });

  host.querySelector('.canvas-footer-actions').addEventListener('click', event => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'zoom-in') zoom(1.15);
    if (action === 'zoom-out') zoom(1 / 1.15);
    if (action === 'fit') {
      autoFit = true;
      fitToContents();
    }
    if (action === 'remove') remove();
  });

  for (const button of dialog.querySelectorAll('.canvas-dialog-close, [data-dialog=cancel]')) {
    button.addEventListener('click', () => dialog.close());
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const node = findNode(dialogNode);
    if (!node || node.type === 'goal') return;
    const title = form.elements.title.value.trim() || info(node).title;
    if (renameOnly && onRenameSession && boundSession(node)) {
      const projectId = project.id;
      const submit = form.querySelector('[type=submit]');
      submit.disabled = true;
      try {
        if (!(await onRenameSession(node, title)) || project?.id !== projectId || dialogNode !== node.id) return;
      } finally {
        submit.disabled = false;
      }
      if (dialog.open) dialog.close();
      nodeElements.get(node.id)?.focus({ preventScroll: true });
      return;
    }
    if (renameOnly || node.type !== 'session') node.title = title;
    if (!renameOnly) node.text = node.type === 'prompt' ? form.elements.text.value : form.elements.text.value.trim();
    dialog.close();
    change();
    nodeElements.get(node.id)?.querySelector('.canvas-node-edit').focus({ preventScroll: true });
  });

  for (const anchor of Object.values(anchors)) {
    const side = boundarySideOf(anchor);
    anchor.addEventListener('click', event => {
      if (!project || event.detail !== 0) return;
      if (side === 'output' && boundarySourceReady()) {
        connectBoundary('output', pendingSource.nodeId, pendingSource.portId);
      } else if (side === 'output' && workflowConnectionsFor(project).output) {
        clearConnection();
        onViewWorkflowOutput?.();
      } else chooseBoundary(side);
    });
    if (side === 'input') anchor.addEventListener('dblclick', () => {
      clearConnection();
      if (anchor === anchors.goal) onEditGoal?.();
      else (onEditWorkflowPrompt || onEditGoal)?.();
    });
  }
  for (const cancel of branchDialog.querySelectorAll('[data-branch-cancel]')) {
    cancel.addEventListener('click', () => branchDialog.close());
  }
  branchForm.addEventListener('submit', saveBranch);

  viewport.addEventListener('contextmenu', openContextMenu);
  document.addEventListener('pointerdown', dismissContextMenu, true);
  document.addEventListener('focusin', dismissContextMenu);
  contextMenu.addEventListener('click', event => {
    const action = event.target.closest('button')?.dataset.action;
    if (!action || !contextTarget) return;
    const { nodeId, edgeId, branchPortId, boundarySide } = contextTarget;
    closeContextMenu();
    if (action === 'context-rename') return openEditor(nodeId, true);
    if (action === 'context-duplicate-session') {
      return addNode(boundSession(findNode(nodeId)), localPlacement(), true);
    }
    if (action === 'context-branch-add') return addBranchPort(edgeId);
    if (action === 'context-branch-edit') return openBranchEditor(edgeId);
    if (action === 'context-branch-remove') return removeBranchPort(edgeId, branchPortId);
    if (action === 'context-remove' && boundarySide) return removeBoundary(boundarySide);
    if (action === 'context-remove') remove(nodeId ?? null, edgeId ?? null);
    if (action === 'context-control-in' || action === 'context-control-out') connectController(nodeId, action.slice('context-'.length));
    if (action === 'context-add-input' || action === 'context-add-output') addPort(nodeId, action === 'context-add-input' ? 'in' : 'out');
    (nodeElements.get(nodeId) || viewport).focus({ preventScroll: true });
  });

  viewport.addEventListener('keydown', event => {
    if (!contextMenu.hidden) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeContextMenu(true);
      }
      return;
    }
    if (event.key === 'Escape' && pendingSource) clearConnection();
    if ((event.key === 'Delete' || event.key === 'Backspace') && (selectedNode || selectedEdge)) {
      event.preventDefault();
      remove();
    }
  });

  viewport.addEventListener('pointerdown', event => {
    if (!project || (event.button !== 0 && event.button !== 1)) return;
    const port = event.target.closest('[data-port]');
    const branchPort = event.target.closest('[data-branch-port]');
    const boundaryButton = event.target.closest('[data-boundary]');
    const element = event.target.closest('[data-node-id]');
    const id = element?.dataset.nodeId;
    const capture = (type, data = {}, target = viewport) => {
      pointer = { type, x: event.clientX, y: event.clientY, id: event.pointerId, moved: false, ...data };
      target.setPointerCapture(event.pointerId);
    };
    if (event.button === 1) {
      capture('pan', { offsetAtStart: { ...offset } });
      event.preventDefault();
      return;
    }
    if (boundaryButton) {
      const side = boundarySideOf(boundaryButton);
      if (side === 'output' && boundarySourceReady()) {
        connectBoundary('output', pendingSource.nodeId, pendingSource.portId);
      } else {
        chooseBoundary(side);
        boundaryButton.focus({preventScroll:true});
        capture('link', {boundarySide:side}, boundaryButton);
      }
      event.preventDefault();
      return;
    }
    if (branchPort) {
      if (chooseBranch(branchPort.dataset.branchBase, branchPort.dataset.branchPort)) capture('link');
      event.preventDefault();
      return;
    }
    if (port?.dataset.port === 'out') {
      if (chooseOutput(id, port.dataset.portId)) {
        port.focus({ preventScroll: true });
        capture('link');
      }
      event.preventDefault();
      return;
    }
    if (port?.dataset.port === 'in') {
      connect(id, port.dataset.portId);
      return;
    }
    if (event.target.closest('button, .canvas-edge-hit, .canvas-boundary-link-hit, .canvas-hint')) return;
    if (id) {
      const node = findNode(id);
      selectNode(id);
      element.focus({ preventScroll: true });
      if (isGoalWorkflow() && id === project.controllerId) return;
      capture('node', { nodeId: id, nodeOrigin: { x: point(node.x), y: point(node.y) } });
      return;
    }
    capture('pan', { offsetAtStart: { ...offset } });
  });

  viewport.addEventListener('pointermove', event => {
    if (pointer?.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    if (!pointer.moved && Math.hypot(dx, dy) < 4) return;
    pointer.moved = true;
    if (pointer.type === 'pan') {
      autoFit = false;
      viewport.classList.add('is-panning');
      offset = { x: pointer.offsetAtStart.x + dx, y: pointer.offsetAtStart.y + dy };
      setPositions();
    }
    if (pointer.type === 'node') {
      const node = findNode(pointer.nodeId);
      node.x = Math.round(pointer.nodeOrigin.x + dx / scale);
      node.y = Math.round(pointer.nodeOrigin.y + dy / scale);
      updateNodePosition(node);
      renderEdges();
      renderBoundary();
    }
    if (pointer.type === 'link') {
      pendingPoint = world(event.clientX, event.clientY);
      renderEdges();
      renderBoundary();
    }
  });

  function finishPointer(event) {
    if (pointer?.id !== event.pointerId) return;
    const action = pointer;
    pointer = null;
    viewport.classList.remove('is-panning');
    const cancelled = event.type === 'pointercancel';
    if (action.type === 'node' && action.moved) {
      const node = findNode(action.nodeId);
      if (!node) return;
      if (cancelled) {
        Object.assign(node, action.nodeOrigin);
        updateNodePosition(node);
        renderEdges();
        renderBoundary();
      } else {
        change();
        nodeElements.get(node.id)?.focus({ preventScroll: true });
      }
    }
    if (action.type === 'link') finishLink(event, action, cancelled);
    if (action.type === 'pan' && !action.moved && !cancelled) {
      clearConnection();
      selectNode(null);
    }
  }

  function finishLink(event, action, cancelled) {
    if (cancelled) return clearConnection();
    if (!action.moved && action.boundarySide === 'output' && workflowConnectionsFor(project).output) {
      clearConnection();
      onViewWorkflowOutput?.();
      return;
    }
    if (action.moved) {
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const port = target?.closest('[data-port]');
      const nodeId = port?.closest('[data-node-id]')?.dataset.nodeId;
      if (action.boundarySide === 'output' && port?.dataset.port === 'out') {
        return connectBoundary('output', nodeId, port.dataset.portId);
      }
      if (port?.dataset.port === 'in') return connect(nodeId, port.dataset.portId);
      if (target?.closest('[data-boundary]') === currentBoundary('output') && boundarySourceReady()) {
        return connectBoundary('output', pendingSource.nodeId, pendingSource.portId);
      }
    }
    pendingPoint = null;
    renderEdges();
    renderBoundary();
  }

  viewport.addEventListener('pointerup', finishPointer);
  viewport.addEventListener('pointercancel', finishPointer);
  viewport.addEventListener('wheel', event => {
    if (!event.deltaY) return;
    event.preventDefault();
    if (pointer) return;
    closeContextMenu();
    const rect = viewport.getBoundingClientRect();
    zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1, { x: event.clientX - rect.left, y: event.clientY - rect.top });
  }, { passive: false });

  viewport.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes(paletteType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    viewport.classList.add('is-drop-target');
    viewport.classList.toggle('is-controller-drop-target', !activityLocked && Boolean(event.target.closest('[data-controller-drop]')));
  });
  viewport.addEventListener('dragleave', event => {
    if (!viewport.contains(event.relatedTarget)) viewport.classList.remove('is-drop-target', 'is-controller-drop-target');
  });
  viewport.addEventListener('drop', event => {
    viewport.classList.remove('is-drop-target', 'is-controller-drop-target');
    const raw = event.dataTransfer?.getData(paletteType);
    if (!raw) return;
    event.preventDefault();
    let node;
    try {
      node = JSON.parse(raw);
    } catch {
      showMessage('无法识别拖入的节点。');
      return;
    }
    if (event.target.closest('[data-controller-drop]')) return bindController(node);
    const location = world(event.clientX, event.clientY);
    addNode(node, { x: location.x - nodeWidth / 2, y: location.y - 28 });
  });

  const resizeObserver = new ResizeObserver(() => {
    if (autoFit) fitToContents();
    else setPositions();
  });
  resizeObserver.observe(viewport);

  function focusNode(id) {
    if (!findNode(id)) return;
    selectNode(id);
    nodeElements.get(id)?.focus({ preventScroll: true });
  }

  return {
    setActivity,
    focusNode,
    focusController() {
      (nodeElements.get(project?.controllerId) || controllerPlaceholder).focus({preventScroll:true});
    },
    focusBoundary(side) {
      currentBoundary(side).focus({preventScroll:true});
    },
    render(nextProject) {
      const newProject = project?.id !== nextProject?.id;
      const changedMode = project?.workflowMode !== nextProject?.workflowMode;
      if (newProject) {
        activityNodes.clear();
        activityRunId = undefined;
        seenDeliveries.clear();
        clearTransfers();
        if (dialog.open) dialog.close();
        if (branchDialog.open) branchDialog.close();
        branchRequest = null;
        selectedNode = null;
        selectedEdge = null;
        pendingSource = null;
        pendingPoint = null;
        pointer = null;
        autoFit = true;
      }
      if (changedMode) {
        pendingSource = null;
        pendingPoint = null;
      }
      project = nextProject ? structuredClone(nextProject) : null;
      if (!project) {
        closeContextMenu();
        nodeLayer.replaceChildren();
        nodeElements.clear();
        renderEdges();
        renderBoundary();
        return;
      }
      if (!findNode(selectedNode)) selectedNode = null;
      if (pendingSource?.nodeId && !findNode(pendingSource.nodeId)) pendingSource = null;
      if (pendingSource?.branchOf && !project.edges.some(edge => edge.id === pendingSource.branchOf
        && edge.branchPorts?.includes(pendingSource.branchPortId))) pendingSource = null;
      if (!project.edges.some(edge => edge.id === selectedEdge)) selectedEdge = null;
      redraw();
      if (newProject || (changedMode && autoFit)) fitToContents();
    },
    addNode(data, edit = true) {
      return addNode(data, localPlacement(), edit);
    },
    focusBranch(id) {
      selectEdge(id);
      edgeLayer.querySelector('[data-edge-id="' + CSS.escape(id) + '"]')?.focus({preventScroll:true});
    },
    fit() {
      autoFit = true;
      fitToContents();
    },
    destroy() {
      clearTransfers();
      resizeObserver.disconnect();
      document.removeEventListener('pointerdown', dismissContextMenu, true);
      document.removeEventListener('focusin', dismissContextMenu);
      host.replaceChildren();
    }
  };
}

