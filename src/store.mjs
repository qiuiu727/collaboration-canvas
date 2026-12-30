import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { maxBranchPorts } from './ui/branches.mjs';
import { sessionReference, workflowBoundSession } from './ui/origin.mjs';

const validId = /^[a-zA-Z0-9_-]{1,96}$/u;
const branchPortIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
const providers = new Set(['codex', 'antigravity']);
const nodeTypes = new Set(['goal', 'prompt', 'session']);
const maximumPorts = 120;
const maximumNodes = 120;
export const maximumNodeText = 6000;
const windowsRenameDelays = [10, 20, 35, 55, 80];
const windowsRenameErrors = new Set(['EPERM', 'EBUSY', 'EACCES']);
const renameWait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export function operationError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function checkedId(value) {
  if (typeof value !== 'string' || !validId.test(value)) throw operationError('标识无效');
  return value;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function replaceJsonFile(temporary, path) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temporary, path);
      return;
    } catch (error) {
      const delay = windowsRenameDelays[attempt];
      if (process.platform !== 'win32' || delay === undefined || !windowsRenameErrors.has(error.code)) throw error;
      // Windows 可能拒绝替换正在读取的文件。短暂等待句柄释放，再原子替换。
      Atomics.wait(renameWait, 0, 0, delay);
    }
  }
}

export function writeJson(path, data) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    replaceJsonFile(temporary, path);
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}

function listJson(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => readJson(join(directory, entry.name)))
    .filter(Boolean);
}

function limitedString(value, maximum, label) {
  if (typeof value !== 'string') return '';
  if (value.length > maximum) throw operationError(label + '过长');
  return value;
}

function boundedInteger(value, minimum, maximum, fallback, label) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw operationError(label + '须在 ' + minimum + '–' + maximum + ' 之间');
  }
  return value;
}

function normalizePorts(ports, defaults, label, limit = maximumPorts) {
  if (ports === undefined) return defaults;
  if (!Array.isArray(ports) || ports.length > limit) {
    throw operationError(label + '端口最多 ' + limit + ' 个');
  }
  const copy = [...ports];
  if (copy.some(port => typeof port !== 'string' || !validId.test(port)) || new Set(copy).size !== copy.length) {
    throw operationError(label + '端口标识无效或重复');
  }
  return copy;
}

function normalizeNodes(rawNodes = []) {
  if (!Array.isArray(rawNodes) || rawNodes.length > maximumNodes) throw operationError('画布最多容纳 120 个节点');
  const seen = new Set();
  let hasGoal = false;
  return rawNodes.map(node => {
    if (!node || !nodeTypes.has(node.type)) throw operationError('节点类型无效');
    const id = checkedId(node.id);
    if (seen.has(id)) throw operationError('节点标识重复');
    seen.add(id);
    if (node.type === 'goal') {
      if (hasGoal) throw operationError('画布只能有一个项目目标节点');
      hasGoal = true;
    }
    if (node.type === 'session' && !providers.has(node.provider)) throw operationError('会话平台无效');
    if (![node.x, node.y].every(value => Number.isFinite(value) && Math.abs(value) <= 100000)) {
      throw operationError('节点位置超出画布范围');
    }
    const inputs = normalizePorts(node.inputs, node.type === 'session' ? ['in'] : [], '输入');
    if (node.type === 'goal' && inputs.length) throw operationError('项目目标只支持输出端口');
    const normalized = {
      ...node,
      id,
      type: node.type,
      x: node.x,
      y: node.y,
      title: limitedString(node.title, 120, '节点标题'),
      text: limitedString(node.text, maximumNodeText, '节点内容'),
      inputs,
      outputs: normalizePorts(node.outputs, ['out'], '输出'),
    };
    if (node.type === 'session') {
      normalized.provider = node.provider;
      if (node.sessionId !== undefined) normalized.sessionId = checkedId(node.sessionId);
    } else {
      delete normalized.sessionId;
    }
    return normalized;
  });
}

function normalizeEdges(rawEdges = [], nodes, controllerId) {
  if (!Array.isArray(rawEdges) || rawEdges.length > 300) throw operationError('画布最多容纳 300 条连线');
  const byId = new Map(nodes.map(node => [node.id, node]));
  const outgoing = new Map(nodes.map(node => [node.id, []]));
  const occupiedInputs = new Map(nodes.map(node => [node.id, new Set()]));
  const edgeIds = new Set();
  const routes = new Set();
  const edges = rawEdges.map(edge => {
    if (!edge || typeof edge !== 'object') throw operationError('连线无效');
    const id = checkedId(edge.id);
    const { from, to, fromPort, toPort, kind } = edge;
    const source = byId.get(from);
    const target = byId.get(to);
    if (!source || !target) throw operationError('连线的节点不存在');
    if (kind !== undefined && !['flow', 'control-in', 'control-out'].includes(kind)) {
      throw operationError('连线类型无效');
    }
    const control = kind === 'control-in' || kind === 'control-out';
    const branch = edge.branchOf !== undefined || edge.branchPortId !== undefined;
    const branchOf = branch ? checkedId(edge.branchOf) : undefined;
    const branchPortId = branch ? checkedId(edge.branchPortId) : undefined;
    const branchPorts = normalizePorts(edge.branchPorts, [], '分支', maxBranchPorts);
    if ((branch && !branchPortIdPattern.test(branchPortId)) || branchPorts.some(port => !branchPortIdPattern.test(port))) {
      throw operationError('分支端口标识无效');
    }
    const route = branch ? ['branch', branchOf, branchPortId].join('/') : [control ? kind : 'flow', from, to].join('/');
    if (edgeIds.has(id) || routes.has(route)) throw operationError('连线重复');
    edgeIds.add(id);
    routes.add(route);

    if (control) {
      const owner = kind === 'control-in' ? to : from;
      if (from === to || owner !== controllerId || edge.condition !== undefined || branch || branchPorts.length) {
        throw operationError('总控连线须与已选总控相连，且不能设置分支条件');
      }
      return { id, from, to, kind };
    }

    if (branch && branchPorts.length) throw operationError('已有分支不能再添加分支端口');
    if (branch && source.type === 'prompt' && target.type !== 'session') throw operationError('提示词分支须指向会话节点');
    let condition;
    if (edge.condition !== undefined) {
      if (typeof edge.condition !== 'string' || (!branch && !edge.condition.trim())) throw operationError('请填写分支条件');
      condition = limitedString(edge.condition.trim(), 500, '分支条件');
    }
    if (target.type === 'goal' || (from === to && !condition && !branch)) {
      throw operationError('普通连线须指向其他会话或提示词节点，回环请设置分支条件');
    }
    if (!condition && !branch) outgoing.get(from).push(to);
    if (fromPort !== undefined && !source.outputs.includes(fromPort)) throw operationError('连线的输出端口不存在');
    if (toPort !== undefined) {
      if (!target.inputs.includes(toPort)) throw operationError('连线的输入端口不存在');
      const occupied = occupiedInputs.get(to);
      if (occupied.has(toPort)) throw operationError('一个输入端口只能连接一个来源');
      occupied.add(toPort);
    }
    const normalized = { ...edge, id, from, to, fromPort, toPort };
    if (condition) normalized.condition = condition;
    else delete normalized.condition;
    if (branchPorts.length) normalized.branchPorts = branchPorts;
    else delete normalized.branchPorts;
    return normalized;
  });

  // 显式输入已经预留，旧连线按原顺序领取空闲端口；总控连线使用独立端口。
  for (const edge of edges) {
    if (edge.kind === 'control-in' || edge.kind === 'control-out') continue;
    if (edge.fromPort === undefined) {
      const { outputs } = byId.get(edge.from);
      if (!outputs.includes('out')) {
        if (outputs.length >= maximumPorts) throw operationError('旧连线缺少默认输出端口');
        outputs.push('out');
      }
      edge.fromPort = 'out';
    }
    if (edge.toPort === undefined) {
      const { inputs } = byId.get(edge.to);
      const occupied = occupiedInputs.get(edge.to);
      let port = inputs.find(input => !occupied.has(input));
      if (!port) {
        if (inputs.length >= maximumPorts) throw operationError('旧连线缺少可用输入端口');
        let suffix = 1;
        port = 'in';
        while (occupied.has(port)) port = 'in-' + ++suffix;
        inputs.push(port);
      }
      occupied.add(port);
      edge.toPort = port;
    }
  }

  const byEdgeId = new Map(edges.map(edge => [edge.id, edge]));
  for (const edge of edges) {
    if (edge.branchOf) {
      const base = byEdgeId.get(edge.branchOf);
      if (!base?.branchPorts?.includes(edge.branchPortId) || base.from !== edge.from || base.fromPort !== edge.fromPort) {
        throw operationError('分支须连接原连线的有效分支端口');
      }
    }
    if (!edge.condition && !edge.branchOf && !edge.branchPorts?.length) continue;
    const source = byId.get(edge.from);
    // 保留暂时未接入上游的提示词分支，运行前再检查上游是否齐全。
    if (source.type !== 'session' && !(source.type === 'prompt' && source.inputs.length)) {
      throw operationError('分支须由会话批阅，请为提示词添加输入端口并连接上游会话');
    }
  }

  const active = new Set();
  const visited = new Set();
  function visit(id) {
    if (active.has(id)) throw operationError('无条件连线不能构成循环，回环请设置分支条件');
    if (visited.has(id)) return;
    active.add(id);
    for (const target of outgoing.get(id)) visit(target);
    active.delete(id);
    visited.add(id);
  }
  for (const node of nodes) visit(node.id);
  return edges;
}

function normalizeCanvas(project) {
  const workflowMode = project.workflowMode ?? 'single';
  if (!['single', 'goal'].includes(workflowMode)) throw operationError('工作流模式无效');
  const goal = limitedString(project.goal, 6000, '项目目标');
  const workflowPrompt = project.workflowPrompt === undefined ? goal : limitedString(project.workflowPrompt, 6000, '工作流输入');
  const goalGuidance = limitedString(project.goalGuidance, 6000, '用户启动引导');
  const goalCriteria = limitedString(project.goalCriteria, 6000, '完成标准');
  const requestedController = project.controllerId ? checkedId(project.controllerId) : '';
  const allNodes = normalizeNodes(project.nodes);
  const retired = new Set(project.retiredSessions);
  const removed = new Set(allNodes.filter(node => node.type === 'session'
    && retired.has(node.provider + '/' + sessionReference(node))).map(node => node.id));
  const nodes = removed.size ? allNodes.filter(node => !removed.has(node.id)) : allNodes;
  const controllerId = nodes.some(node => node.type === 'session' && node.id === requestedController) ? requestedController : '';
  const goalNode = nodes.find(node => node.type === 'goal');
  if (goalNode) goalNode.text = workflowMode === 'goal' ? goal : workflowPrompt;
  let retainedEdges = project.edges;
  if (removed.size && Array.isArray(retainedEdges)) {
    const detached = new Set(retainedEdges.filter(edge => removed.has(edge?.from) || removed.has(edge?.to)).map(edge => edge.id));
    retainedEdges = retainedEdges.filter(edge => !detached.has(edge?.id) && !detached.has(edge?.branchOf));
  }
  const edges = normalizeEdges(retainedEdges, nodes, controllerId);
  const workflowConnections = normalizeWorkflowConnections(project.workflowConnections, { nodes, edges, controllerId });
  return { nodes, edges, goal, workflowMode, workflowPrompt, goalGuidance, goalCriteria, controllerId, workflowConnections };
}

function requireConnectionRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw operationError('工作流端口连线数据无效');
  }
  return value;
}

function normalizeWorkflowConnections(value = {}, canvas) {
  const modes = ['single', 'goal'];
  const directions = ['input', 'output'];
  const record = requireConnectionRecord(value, modes);
  const normalized = {};
  for (const mode of modes) {
    const bindings = requireConnectionRecord(record[mode] ?? {}, directions);
    const candidates = {};
    for (const direction of directions) {
      if (!Object.hasOwn(bindings, direction)) continue;
      const { nodeId, portId } = requireConnectionRecord(bindings[direction], ['nodeId', 'portId']);
      candidates[direction] = { nodeId: checkedId(nodeId), portId: checkedId(portId) };
    }
    const configured = { ...canvas, workflowMode:mode, workflowConnections:{ [mode]:candidates } };
    normalized[mode] = Object.fromEntries(Object.entries(candidates).filter(([direction]) => workflowBoundSession(configured, direction)));
  }
  return normalized;
}

function normalizeProject(project) {
  if (!project || typeof project !== 'object') throw operationError('项目数据无效');
  const canvas = normalizeCanvas(project);
  const name = limitedString(project.name, 100, '项目名称').trim();
  if (!name) throw operationError('请输入项目名称');
  return {
    id: checkedId(project.id),
    name,
    ...canvas,
    context: limitedString(project.context, 12000, '项目摘要'),
    mode: 'real',
    maxRounds: boundedInteger(project.maxRounds, 1, 100, 12, '轮次上限'),
    timeoutSeconds: boundedInteger(project.timeoutSeconds, 1, 3600, 90, '超时秒数'),
    directory: limitedString(project.directory, 2000, '项目目录'),
    cloudSync: project.cloudSync === true,
    createdAt: project.createdAt,
    ...(project.lastPairingPromptId && { lastPairingPromptId: checkedId(project.lastPairingPromptId) }),
    ...(project.retiredSessions?.length && { retiredSessions: project.retiredSessions }),
    updatedAt: new Date().toISOString(),
  };
}

function publicProject(project) {
  const { driveDemoFolder, retiredSessions, ...publicFields } = project;
  return publicFields;
}

export function createStore(directory) {
  const projectsDirectory = join(resolve(directory), 'projects');
  const runsDirectory = join(resolve(directory), 'runs');
  const removedProjectsDirectory = join(resolve(directory), 'deleted-projects');
  mkdirSync(projectsDirectory, { recursive: true });
  mkdirSync(runsDirectory, { recursive: true });
  const projectPath = id => join(projectsDirectory, checkedId(id) + '.json');
  const runDirectory = projectId => join(runsDirectory, checkedId(projectId));
  const runPath = (projectId, runId) => join(runDirectory(projectId), checkedId(runId) + '.json');

  function restoreProject(project) {
    // 旧项目照常载入画布，历史运行文件保留原运行类型。
    return { ...publicProject(project), mode: 'real', ...normalizeCanvas(project) };
  }

  function list() {
    return listJson(projectsDirectory)
      .map(restoreProject)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  function get(id) {
    const project = readJson(projectPath(id));
    return project && restoreProject(project);
  }

  function create(data = {}) {
    const project = normalizeProject({
      name: '未命名项目',
      ...data,
      retiredSessions: undefined,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    writeJson(projectPath(project.id), project);
    return publicProject(project);
  }

  function save(data) {
    const original = readJson(projectPath(data?.id));
    if (!original) throw operationError('项目不存在', 404);
    const project = normalizeProject({
      ...original, ...data, createdAt: original.createdAt, retiredSessions: original.retiredSessions,
    });
    writeJson(projectPath(project.id), project);
    return publicProject(project);
  }

  function retiredSessions(id) {
    return readJson(projectPath(id))?.retiredSessions ?? [];
  }

  function removeSession(projectId, { provider, nodeId }, revokeConnection) {
    const file = projectPath(projectId);
    const original = readJson(file);
    if (!original) throw operationError('项目不存在', 404);
    const removed = provider + '/' + checkedId(nodeId);
    const retired = [...new Set([...(original.retiredSessions ?? []), removed])];
    // 先在同一文件写入删除记录和画布结果。若退出早于撤销配对，启动时可继续完成撤销。
    const project = normalizeProject({ ...original, retiredSessions: retired });
    writeJson(file, project);
    try { revokeConnection(); }
    catch (error) {
      writeJson(file, original);
      throw error;
    }
    return publicProject(project);
  }

  function remove(id, revokeConnections) {
    const path = projectPath(id);
    if (!readJson(path)) throw operationError('项目不存在', 404);
    const remaining = list().filter(project => project.id !== id);
    mkdirSync(removedProjectsDirectory, { recursive: true });
    if (!lstatSync(removedProjectsDirectory).isDirectory()) throw operationError('本机项目回收目录不可用。', 409);
    const archived = join(removedProjectsDirectory, id + '-' + randomUUID() + '.json');
    replaceJsonFile(path, archived);
    try {
      revokeConnections?.();
    } catch (error) {
      // 配对表没有写成功时，将原项目放回列表。
      replaceJsonFile(archived, path);
      throw error;
    }
    return remaining;
  }

  function checkPairingPrompt(projectId) {
    const project = get(projectId);
    if (!project) throw operationError('项目不存在', 404);
    if (project.nodes.length >= maximumNodes) throw operationError('画布已满，请腾出一个节点的位置后再同意配对。', 409);
    return project;
  }

  function importPairingPrompt(projectId, { id, text }) {
    const current = get(projectId);
    if (!current) throw operationError('项目不存在', 404);
    if (current.lastPairingPromptId === id) return { project: current, promptNode: current.nodes.find(node => node.id === id) };
    const project = checkPairingPrompt(projectId);
    let x = 42;
    while (project.nodes.some(node => Math.abs(node.x - x) < 270)) x += 285;
    const node = { id, type: 'prompt', x, y: 66, title: '来自 Codex 的提示词', text, inputs: [], outputs: ['out'] };
    const saved = save({ id: projectId, lastPairingPromptId: id, nodes: [...project.nodes, node] });
    return { project: saved, promptNode: saved.nodes.at(-1) };
  }

  function listRuns(projectId) {
    return listJson(runDirectory(projectId))
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt) || right.id.localeCompare(left.id));
  }

  function getRun(projectId, runId) {
    return readJson(runPath(projectId, runId));
  }

  function saveRun(run) {
    mkdirSync(runDirectory(run.projectId), { recursive: true });
    writeJson(runPath(run.projectId, run.id), run);
    return run;
  }

  function recoverRuns({ preserveLegacyRuns = false } = {}) {
    const projects = readdirSync(runsDirectory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && validId.test(entry.name));
    for (const project of projects) {
      for (const run of listRuns(project.name)) {
        if (preserveLegacyRuns && !(run.protocol >= 2)) continue;
        const retryable = run.status === 'failed' && run.retryable;
        if (!['running', 'paused'].includes(run.status) && !retryable) continue;
        if (run.awaitingInput) run.awaitingInput = false;
        run.retryable = false;
        if (Array.isArray(run.retryTaskIds)) run.retryTaskIds = [];
        const reason = '应用已关闭，原运行中断。';
        for (const item of run.guidance ?? []) {
          if (['queued','dispatched','received'].includes(item.status)) {
            item.status = 'failed';
            item.error = reason;
          }
        }
        if (!retryable) {
          const activeIds = new Set(run.activeTaskIds ?? [run.activeTaskId]);
          const tasks = run.tasks.filter(entry => activeIds.has(entry.id) && ['dispatched', 'received', 'processing'].includes(entry.status));
          if (Array.isArray(run.activeTaskIds)) run.activeTaskIds = [];
          const time = new Date().toISOString();
          for (const task of tasks) {
            task.status = 'failed';
            task.error = reason;
          }
          run.status = 'failed';
          run.error = reason;
          run.updatedAt = time;
          run.endedAt = time;
          for (const task of tasks.length ? tasks : [null]) {
            run.events.push({ id: randomUUID(), type: 'failed', taskId: task?.id || null, time, actor: task?.to || null, text: reason });
          }
        }
        saveRun(run);
      }
    }
  }

  return { list, get, create, save, remove, removeSession, retiredSessions,
    checkPairingPrompt, importPairingPrompt, listRuns, getRun, saveRun, recoverRuns };
}

